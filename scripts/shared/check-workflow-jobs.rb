require 'yaml'

workflow_directory = ARGV.fetch(0)
workflows = Dir.glob(File.join(workflow_directory, '*.{yml,yaml}'))
abort "No workflows found in #{workflow_directory}" if workflows.empty?

maximum_timeout = 30
violations = []

workflows.each do |path|
  workflow = YAML.safe_load_file(path, aliases: true)
  workflow.fetch('jobs').each do |job_id, job|
    concurrency = job.fetch('concurrency', {})
    if concurrency.is_a?(Hash) && concurrency.fetch('group', '').start_with?('main-writer-') &&
       (concurrency['queue'] != 'max' || concurrency['cancel-in-progress'] != false)
      violations << "#{path}: writer job #{job_id} must queue pending jobs and keep active jobs running"
    end

    # Reusable workflows set timeouts on their own jobs.
    next if job.key?('uses')

    timeout = job['timeout-minutes']
    unless timeout.is_a?(Integer) && timeout.between?(1, maximum_timeout)
      violations << "#{path}: job #{job_id} must set timeout-minutes to an integer from 1 to #{maximum_timeout}"
      next
    end

    # A stalled suite should fail its own step before Actions cancels the job.
    next unless %w[js-test rust-test].include?(job_id)

    job.fetch('steps').each do |step|
      next unless step['run']&.match?(/\A(?:npm test|bun (?:run )?test|deno test|cargo test)\b/)

      limit = step['timeout-minutes']
      next if limit.is_a?(Integer) && limit.positive? && limit < timeout

      violations << "#{path}: #{step['name']} needs a positive timeout below #{timeout} minutes"
    end
  end
end

abort violations.join("\n") unless violations.empty?
puts "Checked job timeouts and writer queues in #{workflows.length} workflows"
