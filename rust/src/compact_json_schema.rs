//! Lossless deduplication at JSON Schema positions, with references kept valid.

use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

const MAPS: &[&str] = &[
    "$defs",
    "definitions",
    "properties",
    "patternProperties",
    "dependentSchemas",
    "dependencies",
];
const LISTS: &[&str] = &["allOf", "anyOf", "oneOf", "prefixItems", "items"];
const SINGLE: &[&str] = &[
    "additionalItems",
    "additionalProperties",
    "contains",
    "contentSchema",
    "if",
    "then",
    "else",
    "items",
    "not",
    "propertyNames",
    "unevaluatedItems",
    "unevaluatedProperties",
];

fn pointer_key(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

fn pointer_prefixes(path: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(path), |segment| {
        segment.rsplit_once('/').map(|(p, _)| p)
    })
    .take_while(|segment| !segment.is_empty())
}

fn decode_fragment(fragment: &str) -> Option<String> {
    let mut bytes = fragment.bytes();
    let mut decoded = Vec::with_capacity(fragment.len());
    while let Some(byte) = bytes.next() {
        decoded.push(if byte == b'%' {
            let digits = [bytes.next()?, bytes.next()?];
            u8::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?
        } else {
            byte
        });
    }
    String::from_utf8(decoded).ok()
}

fn protect_references(object: &Map<String, Value>, protected: &mut HashSet<String>) {
    for key in ["$ref", "$dynamicRef", "$recursiveRef"] {
        if let Some(target) = object
            .get(key)
            .and_then(Value::as_str)
            .and_then(|reference| reference.split_once('#'))
            .and_then(|(_, fragment)| decode_fragment(fragment))
            .filter(|target| target.starts_with('/'))
        {
            // A URI-qualified pointer can also refer into this document.
            protected.extend(pointer_prefixes(&target).map(str::to_owned));
        }
    }
}

#[derive(Default)]
struct Scan {
    groups: HashMap<String, Vec<String>>,
    protected: HashSet<String>,
}

impl Scan {
    fn visit(&mut self, node: &Value, path: String, scoped: bool) {
        let Some(object) = node.as_object() else {
            return;
        };
        let scoped = scoped
            || (!path.is_empty()
                && ["$id", "id", "$schema"]
                    .iter()
                    .any(|key| object.contains_key(*key)));
        protect_references(object, &mut self.protected);
        if scoped
            || ["$anchor", "$dynamicAnchor", "$recursiveAnchor"]
                .iter()
                .any(|key| object.contains_key(*key))
        {
            // Keep anchors in place, and leave embedded schema resources intact.
            self.protected
                .extend(pointer_prefixes(&path).map(str::to_owned));
        }
        // Visit only schema positions. The instance data in enums, constants
        // and examples can contain arbitrary schema-shaped objects.
        for key in MAPS {
            if let Some(entries) = object.get(*key).and_then(Value::as_object) {
                for (name, child) in entries {
                    self.visit(child, format!("{path}/{key}/{}", pointer_key(name)), scoped);
                }
            }
        }
        for key in LISTS {
            if let Some(entries) = object.get(*key).and_then(Value::as_array) {
                for (index, child) in entries.iter().enumerate() {
                    self.visit(child, format!("{path}/{key}/{index}"), scoped);
                }
            }
        }
        for key in SINGLE {
            if let Some(child @ Value::Object(_)) = object.get(*key) {
                self.visit(child, format!("{path}/{key}"), scoped);
            }
        }
        if !path.is_empty() && !scoped {
            let encoded = node.to_string();
            if encoded.len() > "{\"$ref\":\"#/$defs/shared1\"}".len() {
                self.groups.entry(encoded).or_default().push(path);
            }
        }
    }
}

struct Edit {
    path: String,
    name: String,
    retained: bool,
}

pub fn compact(schema: &mut Value) {
    if !schema.is_object() || schema.get("$defs").is_some_and(|defs| !defs.is_object()) {
        return;
    }
    let mut scan = Scan::default();
    scan.visit(schema, String::new(), false);
    let mut groups: Vec<_> = scan
        .groups
        .into_iter()
        .filter(|(_, paths)| paths.len() > 1)
        .collect();
    // Parents are always larger than their children. Choose one copy as the
    // definition and stop counting children in the discarded copies.
    groups.sort_unstable_by(|(left, _), (right, _)| {
        right.len().cmp(&left.len()).then_with(|| left.cmp(right))
    });
    let mut discarded = HashSet::new();
    let mut edits = Vec::new();
    let defs = schema.get("$defs").and_then(Value::as_object);
    let mut has_definitions = defs.is_some_and(|defs| !defs.is_empty());
    let mut serial = 1;
    for (encoded, paths) in groups {
        let copies: Vec<_> = paths
            .into_iter()
            .filter(|path| {
                !scan.protected.contains(path)
                    && !pointer_prefixes(path).any(|p| discarded.contains(p))
            })
            .collect();
        if copies.len() < 2 {
            continue;
        }
        let mut name = format!("shared{serial}");
        while defs.is_some_and(|defs| defs.contains_key(&name))
            || scan.protected.contains(&format!("/$defs/{name}"))
        {
            serial += 1;
            name = format!("shared{serial}");
        }
        let ref_size = format!(r##"{{"$ref":"#/$defs/{name}"}}"##).len();
        let overhead = name.len()
            + 3
            + usize::from(has_definitions)
            + 11 * usize::from(edits.is_empty() && defs.is_none());
        if (copies.len() - 1) * encoded.len() <= copies.len() * ref_size + overhead {
            continue;
        }
        for (index, path) in copies.into_iter().enumerate() {
            if index > 0 {
                discarded.insert(path.clone());
            }
            edits.push(Edit {
                path,
                name: name.clone(),
                retained: index == 0,
            });
        }
        serial += 1;
        has_definitions = true;
    }
    if edits.is_empty() {
        return;
    }
    // Apply descendants first so the retained parent includes their changes.
    edits.sort_unstable_by_key(|edit| std::cmp::Reverse(edit.path.len()));
    let mut added = Map::new();
    for Edit {
        path,
        name,
        retained,
    } in edits
    {
        let node = schema.pointer_mut(&path).expect("planned schema position");
        let replacement = json!({"$ref": format!("#/$defs/{name}")});
        if retained {
            added.insert(name, std::mem::replace(node, replacement));
        } else {
            *node = replacement;
        }
    }
    let defs = schema
        .as_object_mut()
        .expect("root schema object")
        .entry("$defs")
        .or_insert_with(|| Value::Object(Map::new()));
    defs.as_object_mut()
        .expect("schema definitions map")
        .append(&mut added);
}
