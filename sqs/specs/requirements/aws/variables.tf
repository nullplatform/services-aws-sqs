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
}

variable "kms_key_arns" {
  description = "KMS keys the agent may use to create SSE-KMS queues (kms:DescribeKey, kms:GenerateDataKey, kms:Decrypt). Defaults to every key; restrict it to the keys your teams use."
  type        = list(string)
  default     = ["*"]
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

variable "link_users_enabled" {
  description = "Let the permissions role create the IAM user and access key of each link. Set it to false once every link grants access through the scope roles (scope_links_enabled)."
  type        = bool
  default     = true
}

variable "scope_links_enabled" {
  description = "Let links grant access through the IAM role of each scope: the permissions role asks CloudFormation for the link's policy, from a fixed template, and attaches it to the scope roles. The agent turns it on with SQS_SCOPE_LINK_TEMPLATE_URL and SQS_SCOPE_LINK_STACK_ROLE_ARN."
  type        = bool
  default     = false
}

variable "scope_links_template_bucket" {
  description = "Name of an existing private S3 bucket, in the provider's region, where the link policy template is stored. No workload identity may write to it. Required when scope_links_enabled is true."
  type        = string
  default     = ""
}

variable "scope_links_policies_path" {
  description = "IAM path of the link policies. Scope roles only ever get policies under it."
  type        = string
  default     = "/nullplatform/scope-links/"

  validation {
    condition     = can(regex("^/([A-Za-z0-9_+=,.@/-]+/)+$", var.scope_links_policies_path))
    error_message = "scope_links_policies_path must start and end with / and cannot be the root path, e.g. /nullplatform/scope-links/"
  }
}

variable "scope_roles_path" {
  description = "IAM path of the scope roles the link policies are attached to."
  type        = string
  default     = "/nullplatform/custom-scopes/"

  validation {
    condition     = can(regex("^/([A-Za-z0-9_+=,.@/-]+/)+$", var.scope_roles_path))
    error_message = "scope_roles_path must start and end with / and cannot be the root path, e.g. /nullplatform/custom-scopes/"
  }
}

variable "scope_roles_managed_by" {
  description = "Value of the managed-by tag the scope role template sets. Link policies are attached only to roles that carry it."
  type        = string
  default     = "nullplatform-scope-roles"
}

variable "scope_roles_name_prefix" {
  description = "Prefix of the scope roles: each one is named <prefix>-<scope id>. The agent receives it as SQS_SCOPE_ROLE_PREFIX when it is not the default."
  type        = string
  default     = "nullplatform-scopes"
}
