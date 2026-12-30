# The queue console's role: off unless it is asked for, trusted by exact roles only, and able to work
# messages and nothing else. The provider is a mock: nothing reaches AWS.
# Run with `tofu init -backend=false && tofu test`.

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::123456789012:policy/test" }
  }
}

variables {
  cluster_name      = "test"
  state_bucket_name = "test-state"
}

run "off_by_default" {
  command = plan

  assert {
    condition     = length(aws_iam_role.console) + length(aws_iam_policy.console) + length(aws_iam_role_policy_attachment.console) == 0
    error_message = "without console_enabled there is no console role"
  }
  assert {
    condition     = output.console_role_arn == ""
    error_message = "without console_enabled there is no role to publish"
  }
  assert {
    condition     = length(aws_iam_role.nullplatform_sqs) == 1 && length(aws_iam_policy.this) == 4
    error_message = "the service's own role is the same with or without the console"
  }
}

run "the_role_and_who_may_assume_it" {
  command = plan

  variables {
    console_enabled           = true
    console_trusted_role_arns = ["arn:aws:iam::123456789012:role/console-worker"]
  }

  assert {
    condition     = aws_iam_role.console[0].name == "nullplatform_test_sqs_console_role"
    error_message = "the role is named after the cluster"
  }
  assert {
    condition = jsondecode(aws_iam_role.console[0].assume_role_policy).Statement == [{
      Effect    = "Allow"
      Principal = { AWS = ["arn:aws:iam::123456789012:role/console-worker"] }
      Action    = "sts:AssumeRole"
    }]
    error_message = "only the roles listed may assume it: not the agent's"
  }
  assert {
    condition     = length(aws_iam_role.nullplatform_sqs) == 1 && length(aws_iam_policy.this) == 4
    error_message = "the service's own role does not change"
  }
}

run "messages_and_nothing_else" {
  command = plan

  variables {
    console_enabled           = true
    console_trusted_role_arns = ["arn:aws:iam::123456789012:role/console-worker"]
    console_extra_queue_arns  = ["arn:aws:sqs:us-east-1:123456789012:legacy-dlq"]
    kms_key_arns              = ["arn:aws:kms:us-east-1:123456789012:key/k-1"]
  }

  assert {
    condition = toset(flatten([for statement in jsondecode(aws_iam_policy.console[0].policy).Statement : statement.Action])) == toset([
      "sqs:GetQueueAttributes", "sqs:ListQueueTags", "sqs:ListDeadLetterSourceQueues", "sqs:ListMessageMoveTasks",
      "sqs:ReceiveMessage", "sqs:ChangeMessageVisibility", "sqs:DeleteMessage", "sqs:StartMessageMoveTask", "sqs:CancelMessageMoveTask",
      "sqs:SendMessage", "kms:Decrypt", "kms:GenerateDataKey",
    ])
    error_message = "every action is one the console makes: no wildcard, no PurgeQueue, DeleteQueue, SetQueueAttributes, IAM or S3"
  }
  assert {
    condition = { for statement in jsondecode(aws_iam_policy.console[0].policy).Statement : statement.Sid => statement.Resource } == {
      ReadQueues             = ["arn:aws:sqs:*:123456789012:np-*", "arn:aws:sqs:us-east-1:123456789012:legacy-dlq"]
      WorkDeadLetters        = ["arn:aws:sqs:*:123456789012:np-*", "arn:aws:sqs:us-east-1:123456789012:legacy-dlq"]
      SendBack               = ["arn:aws:sqs:*:123456789012:np-*"]
      UseQueueKeysThroughSqs = ["arn:aws:kms:us-east-1:123456789012:key/k-1"]
    }
    error_message = "only the queues of this service, and the extra dead-letter queues, to which nothing is sent"
  }
  assert {
    condition     = one([for statement in jsondecode(aws_iam_policy.console[0].policy).Statement : statement.Condition if statement.Sid == "UseQueueKeysThroughSqs"]) == { StringLike = { "kms:ViaService" = "sqs.*.amazonaws.com" } }
    error_message = "the keys are used through SQS only"
  }
}

run "no_keys_unless_they_are_named" {
  command = plan

  variables {
    console_enabled           = true
    console_trusted_role_arns = ["arn:aws:iam::123456789012:role/console-worker"]
  }

  assert {
    condition     = [for statement in jsondecode(aws_iam_policy.console[0].policy).Statement : statement.Sid] == ["ReadQueues", "WorkDeadLetters", "SendBack"]
    error_message = "the console's role has no KMS permission by default"
  }
  assert {
    condition     = jsondecode(aws_iam_policy.this["kms"].policy).Statement[0].Resource == ["*"]
    error_message = "the service's own role is the same as without the console"
  }
}

run "no_keys_no_statement" {
  command = plan

  variables {
    console_enabled           = true
    console_trusted_role_arns = ["arn:aws:iam::123456789012:role/console-worker"]
    kms_key_arns              = []
  }

  assert {
    condition     = [for statement in jsondecode(aws_iam_policy.console[0].policy).Statement : statement.Sid] == ["ReadQueues", "WorkDeadLetters", "SendBack"]
    error_message = "without keys the policy has no KMS statement"
  }
  assert {
    condition     = jsondecode(aws_iam_policy.this["kms"].policy).Statement[0].Resource == ["arn:aws:kms:*:123456789012:key/none"]
    error_message = "and the service's own role can use no key"
  }
}

run "the_prefix_is_a_name" {
  command = plan

  variables {
    resource_name_prefix = ""
  }

  expect_failures = [var.resource_name_prefix]
}

run "the_prefix_has_no_wildcard" {
  command = plan

  variables {
    resource_name_prefix = "*"
  }

  expect_failures = [var.resource_name_prefix]
}

run "it_needs_someone_to_trust" {
  command = plan

  variables {
    console_enabled = true
  }

  expect_failures = [aws_iam_role.console]
}

run "wildcards_are_refused" {
  command = plan

  variables {
    console_enabled           = true
    console_trusted_role_arns = ["arn:aws:iam::123456789012:role/*"]
    console_extra_queue_arns  = ["arn:aws:sqs:us-east-1:123456789012:*"]
  }

  expect_failures = [var.console_trusted_role_arns, var.console_extra_queue_arns]
}

run "nothing_without_iam_create_role" {
  command = plan

  variables {
    iam_create_role           = false
    console_enabled           = true
    console_trusted_role_arns = ["arn:aws:iam::123456789012:role/console-worker"]
  }

  assert {
    condition     = length(aws_iam_role.console) == 0 && output.console_role_arn == ""
    error_message = "iam_create_role = false creates no resource at all"
  }
}
