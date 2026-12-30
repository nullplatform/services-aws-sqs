variable "region" {
  description = "Region the IAM resources are created through. IAM is global; this only selects the API endpoint."
  type        = string
  default     = "us-east-1"
}

variable "agent_role_arn" {
  description = "ARN of the primary nullplatform agent IRSA role allowed to assume this permissions role via sts:AssumeRole, and always a trusted principal of the role's trust policy. Defaults (when empty) to the conventional agent role for the cluster: arn:aws:iam::<account>:role/nullplatform-<cluster_name>-agent-role."
  type        = string
  default     = ""

  validation {
    condition     = var.agent_role_arn == "" || can(regex("^arn:aws:iam::[0-9]{12}:role/.+", var.agent_role_arn))
    error_message = "agent_role_arn must be empty (to use the derived default) or match arn:aws:iam::<account-id>:role/<role-name>"
  }
}

variable "additional_agent_role_arns" {
  description = "Extra IAM role ARNs allowed to assume this permissions role, appended to agent_role_arn in the trust policy. Defaults to none."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for arn in var.additional_agent_role_arns : can(regex("^arn:aws:iam::[0-9]{12}:role/.+", arn))])
    error_message = "each additional_agent_role_arns entry must match arn:aws:iam::<account-id>:role/<role-name>"
  }
}

variable "cluster_name" {
  description = "Name of the cluster the nullplatform agent runs in. Used only to derive default names for the permissions role, the policy prefix and the agent role ARN."
  type        = string
}

variable "role_name" {
  description = "Override for the SQS permissions IAM role name. Defaults to nullplatform_{cluster_name}_sqs_role."
  type        = string
  default     = ""
}

variable "policies_name_prefix" {
  description = "Override for the IAM policy name prefix. Defaults to nullplatform_{cluster_name}."
  type        = string
  default     = ""
}

variable "resource_name_prefix" {
  description = "Prefix of the queues and IAM users this service manages. The permissions are scoped to resources matching it, so the agent cannot reach queues or users created outside nullplatform."
  type        = string
  default     = "np-"

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]+$", var.resource_name_prefix))
    error_message = "resource_name_prefix must have at least one character, and only letters, digits, - and _: the permissions are scoped to the names that start with it"
  }
}

variable "kms_key_arns" {
  description = "ARNs of the KMS keys of your SSE-KMS queues. The service's role gets kms:DescribeKey, kms:GenerateDataKey and kms:Decrypt on them, and the console's role kms:GenerateDataKey and kms:Decrypt, through SQS only. An empty list gives neither role a KMS permission. When it is not set, the console's role gets none and the service's role may use every key."
  type        = list(string)
  default     = null
}

variable "iam_create_role" {
  description = "Whether to create the permissions role and its policies. When false, the module produces no resources."
  type        = bool
  default     = true
}

variable "iam_resource_tags_json" {
  description = "Tags to apply to IAM resources created by this module."
  type        = map(string)
  default     = {}
}

variable "state_bucket_name" {
  description = "Name of the existing S3 bucket holding the tofu state for every SQS service. The agent receives it as SQS_S3_STATE_BUCKET; this grants the permissions role access to the services/sqs/ prefix of it."
  type        = string
}

variable "console_enabled" {
  description = "Whether to create the role the queue console's worker assumes to read a queue and work its dead-letter queue. Off by default: without it the service runs the same, and has no console."
  type        = bool
  default     = false
}

variable "console_trusted_role_arns" {
  description = "Exact ARNs of the IAM roles allowed to assume the console's role: the identity of the worker that runs the queue console. Required with console_enabled. The agent's role is not added by default."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for arn in var.console_trusted_role_arns : can(regex("^arn:aws:iam::[0-9]{12}:role/[^*]+$", arn))])
    error_message = "each console_trusted_role_arns entry must be an exact arn:aws:iam::<account-id>:role/<role-name>, without wildcards"
  }
}

variable "console_extra_queue_arns" {
  description = "Exact ARNs of dead-letter queues created outside nullplatform (their names do not start with resource_name_prefix) that the console may open too. It never sends to them."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for arn in var.console_extra_queue_arns : can(regex("^arn:aws:sqs:[a-z0-9-]+:[0-9]{12}:[A-Za-z0-9_-]{1,80}(\\.fifo)?$", arn))])
    error_message = "each console_extra_queue_arns entry must be an exact arn:aws:sqs:<region>:<account-id>:<queue-name>, without wildcards"
  }
}

variable "console_role_name" {
  description = "Override for the console's IAM role name. Defaults to nullplatform_{cluster_name}_sqs_console_role."
  type        = string
  default     = ""
}
