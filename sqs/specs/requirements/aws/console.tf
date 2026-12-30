# The queue console's role (worker/README.md): what the console's worker assumes, once per action,
# with a session policy that names one queue and its dead-letter queue. Off by default. It can read,
# send, receive and delete messages, and nothing else: it cannot create, change, purge or delete a
# queue, and it holds nothing on IAM or on the state bucket.

locals {
  console_create    = local.iam_create && var.console_enabled
  console_role_name = var.console_role_name != "" ? var.console_role_name : "nullplatform_${var.cluster_name}_sqs_console_role"

  console_managed_queues = "arn:aws:sqs:*:${local.account_id}:${var.resource_name_prefix}*"
  console_queues         = concat([local.console_managed_queues], var.console_extra_queue_arns)

  console_policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Sid    = "ReadQueues"
          Effect = "Allow"
          Action = [
            "sqs:GetQueueAttributes",
            "sqs:ListQueueTags",
            "sqs:ListDeadLetterSourceQueues",
            "sqs:ListMessageMoveTasks",
          ]
          Resource = local.console_queues
        },
        {
          Sid    = "WorkDeadLetters"
          Effect = "Allow"
          Action = [
            "sqs:ReceiveMessage",
            "sqs:ChangeMessageVisibility",
            "sqs:DeleteMessage",
            "sqs:StartMessageMoveTask",
            "sqs:CancelMessageMoveTask",
          ]
          Resource = local.console_queues
        },
        {
          # Only to queues this service manages: the extra ones are dead-letter queues.
          Sid      = "SendBack"
          Effect   = "Allow"
          Action   = ["sqs:SendMessage"]
          Resource = [local.console_managed_queues]
        },
      ],
      length(local.console_kms_key_arns) == 0 ? [] : [
        {
          Sid       = "UseQueueKeysThroughSqs"
          Effect    = "Allow"
          Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
          Resource  = local.console_kms_key_arns
          Condition = { StringLike = { "kms:ViaService" = "sqs.*.amazonaws.com" } }
        },
      ],
    )
  })
}

resource "aws_iam_role" "console" {
  count = local.console_create ? 1 : 0

  name        = local.console_role_name
  description = "Assumed by the queue console's worker, one queue at a time, for the aws-sqs service"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = var.console_trusted_role_arns }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = local.iam_default_tags

  lifecycle {
    precondition {
      condition     = length(var.console_trusted_role_arns) > 0
      error_message = "console_enabled needs console_trusted_role_arns: the role of the worker that runs the queue console."
    }
  }
}

resource "aws_iam_policy" "console" {
  count = local.console_create ? 1 : 0

  name        = "${local.policies_name_prefix}_sqs_console_policy"
  description = "queue console permissions for the nullplatform aws-sqs service"
  policy      = local.console_policy

  tags = local.iam_default_tags
}

resource "aws_iam_role_policy_attachment" "console" {
  count = local.console_create ? 1 : 0

  role       = aws_iam_role.console[0].name
  policy_arn = aws_iam_policy.console[0].arn
}
