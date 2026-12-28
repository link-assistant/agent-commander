//! Resolve only explicit policy uses. A model, value or key sharing an ID
//! with a definition is still an ordinary reference in the statement.
use super::{canonical, schema, Record, Source};
use links_notation::{
    parse_lino_to_cst, parse_lino_to_links, resolve_references, CstKind, LiNo, ParseError,
    ResolvedGraph,
};
use std::collections::{HashMap, HashSet};

type Link = LiNo<String>;

fn parser_error(source: &str, e: &ParseError) -> String {
    // Display includes an excerpt of the input, which may contain tokens.
    match e {
        ParseError::SyntaxError(error) => format!(
            "{source}:{}: Syntax error at {}",
            error.line,
            error.summary()
        ),
        ParseError::NestingTooDeep(error) => {
            format!("{source}:{}: {}", error.line, error.summary())
        }
        _ => format!("{source}:1: LiNo parser error"),
    }
}

fn references(link: &Link) -> Result<Vec<&str>, String> {
    let Link::Link { id: None, values } = link else {
        return Err("expected an anonymous statement".into());
    };
    values
        .iter()
        .map(|child| match child {
            Link::Ref(id) => Ok(id.as_str()),
            Link::Link { .. } => {
                Err("expected ordered references, not a nested definition or link".into())
            }
        })
        .collect()
}

struct Row<'a> {
    line: usize,
    fields: Vec<&'a str>,
}

struct Policy<'a> {
    line: usize,
    body: Vec<Row<'a>>,
}

struct Document<'a> {
    source: &'a str,
    graph: ResolvedGraph,
    policies: &'a HashMap<&'a str, Policy<'a>>,
    used: HashSet<usize>,
    records: Vec<Record>,
    remaining: usize,
}

impl Document<'_> {
    fn expand(
        &mut self,
        row: &Row<'_>,
        tool: Option<&str>,
        profile: Option<&str>,
        stack: &mut Vec<usize>,
    ) -> Result<(), String> {
        let at = Source::new(self.source, row.line);
        if stack.len() > 64 || self.remaining == 0 {
            return Err(format!("{at}: policy expansion limit exceeded"));
        }
        self.remaining -= 1;
        if row.fields.first() == Some(&"uses") {
            let handle = row
                .fields
                .get(1)
                .and_then(|id| self.graph.by_id.get(*id))
                .copied()
                .filter(|&h| row.fields.len() == 2 && self.graph.nodes[h].defined)
                .ok_or_else(|| format!("{at}: uses requires one defined policy target"))?;
            if stack.contains(&handle) {
                return Err(format!("{at}: cycle in policy uses"));
            }
            stack.push(handle);
            self.used.insert(handle);
            let id = row.fields[1];
            for child in &self.policies[id].body {
                self.expand(child, tool, profile, stack)?;
            }
            stack.pop();
        } else {
            let (key, value) =
                schema::setting(&row.fields, tool).map_err(|e| format!("{at}: {e}"))?;
            self.records.push(Record {
                tool: tool.map(str::to_owned),
                profile: profile.map(str::to_owned),
                key,
                value,
                at,
            });
        }
        Ok(())
    }
}

pub(super) fn parse(text: &str, source: &str) -> Result<Vec<Record>, String> {
    let trimmed = text.trim_start();
    if trimmed.starts_with('{')
        || trimmed.starts_with("(o:")
        || trimmed
            .strip_prefix('(')
            .is_some_and(|s| s.trim_start_matches([' ', '\t']).starts_with(['\r', '\n']))
    {
        return super::object::parse(text, source);
    }
    let roots = parse_lino_to_links(text).map_err(|e| parser_error(source, &e))?;
    let concrete = parse_lino_to_cst(text).map_err(|e| parser_error(source, &e))?;
    // One token per decoded ID, in document order (including quoted IDs).
    let mut number = 1;
    let mut lines = concrete.tokens().into_iter().filter_map(|token| {
        let start = number;
        number += token
            .text()
            .replace("\r\n", "\n")
            .matches(['\r', '\n'])
            .count();
        (token.kind == CstKind::Reference).then_some(start)
    });
    let mut statements = vec![];
    let mut policies = HashMap::<&str, Policy>::new();
    for root in &roots {
        let line = lines.next().unwrap_or(1);
        let at = Source::new(source, line);
        match root {
            Link::Link {
                id: Some(id),
                values,
            } if !values.is_empty()
                && !matches!(id.as_str(), "defaults" | "tool" | "profile" | "schema") =>
            {
                if let Some(first) = policies.get(id.as_str()) {
                    return Err(format!(
                        "{at}: duplicate policy definition (first defined on line {})",
                        first.line
                    ));
                }
                let mut body = vec![];
                for child in values {
                    let line = lines.next().unwrap_or(line);
                    let fields =
                        references(child).map_err(|e| format!("{source}:{line}: policy: {e}"))?;
                    lines.by_ref().take(fields.len().saturating_sub(1)).count();
                    body.push(Row { line, fields });
                }
                policies.insert(id, Policy { line, body });
            }
            Link::Link { id: None, .. } => {
                let fields = references(root).map_err(|e| format!("{at}: {e}"))?;
                lines.by_ref().take(fields.len().saturating_sub(1)).count();
                statements.push(Row { line, fields });
            }
            _ => {
                return Err(format!(
                    "{at}: expected an anonymous statement or named policy with a body"
                ))
            }
        }
    }
    let graph = resolve_references(&roots).map_err(|e| format!("{source}:1: {e}"))?;
    let mut doc = Document {
        source,
        graph,
        policies: &policies,
        used: HashSet::new(),
        records: vec![],
        remaining: 100_000,
    };
    let mut version_seen = false;
    for mut row in statements {
        let at = Source::new(source, row.line);
        if row.fields.first() == Some(&"schema") {
            if version_seen || row.fields != ["schema", "1"] {
                return Err(format!("{at}: expected one schema 1 declaration"));
            }
            version_seen = true;
            continue;
        }
        let (profile, tool, rest) = match row.fields.as_slice() {
            ["profile", name, "tool", agent, rest @ ..] => {
                (Some(*name), Some(canonical(agent)), rest)
            }
            ["profile", name, rest @ ..] => (Some(*name), None, rest),
            ["tool", agent, rest @ ..] => (None, Some(canonical(agent)), rest),
            ["defaults", rest @ ..] => (None, None, rest),
            _ => return Err(format!("{at}: expected schema, defaults, tool or profile")),
        };
        if profile == Some("") || tool == Some("") {
            return Err(format!("{at}: empty tool or profile name"));
        }
        row.fields = rest.to_vec();
        doc.expand(&row, tool, profile, &mut vec![])?;
    }
    if let Some(line) = doc
        .policies
        .iter()
        .filter_map(|(id, p)| (!doc.used.contains(&doc.graph.by_id[*id])).then_some(p.line))
        .min()
    {
        return Err(format!(
            "{source}:{line}: unused named definition, refer to policies with uses"
        ));
    }
    Ok(doc.records)
}
