require 'yaml'

workflow_directory = ARGV.fetch(0)
workflows = Dir.glob(File.join(workflow_directory, '*.{yml,yaml}'))
abort "No workflows found in #{workflow_directory}" if workflows.empty?

maximum_timeout = 30
violations = []

workflows.each do |path|
  YAML.safe_load_file(path, aliases: true).fetch('jobs').each do |job_id, job|
    # Reusable workflows set timeouts on their own jobs.
    next if job.key?('uses')

    timeout = job['timeout-minutes']
    next if timeout.is_a?(Integer) && timeout.between?(1, maximum_timeout)

    violations << "#{path}: job #{job_id} must set timeout-minutes to an integer from 1 to #{maximum_timeout}"
  end
end

abort violations.join("\n") unless violations.empty?
puts "Checked job timeouts in #{workflows.length} workflows"
