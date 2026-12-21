################################################################################
# Role-based links (optional)
#
# A link can grant access to its queue through the IAM role of each scope of
# the application instead of an IAM user with access keys. The link's policy is
# created by CloudFormation from one fixed template, with a service role of its
# own, under scope_links_policies_path. The permissions role can only ask for
# that stack and attach its policy to the scope roles: roles under
# scope_roles_path that carry the tag the scope role template sets.
################################################################################

locals {
  scope_links_create = local.iam_create && var.scope_links_enabled

  scope_links_region       = var.region
  scope_links_stack_prefix = "np-scope-link"
  scope_links_stacks_arn   = "arn:aws:cloudformation:${local.scope_links_region}:${local.account_id}:stack/${local.scope_links_stack_prefix}-*/*"
  scope_links_policies_arn = "arn:aws:iam::${local.account_id}:policy${var.scope_links_policies_path}*"
  scope_links_roles_arn    = "arn:aws:iam::${local.account_id}:role${var.scope_roles_path}*"

  scope_links_template_key = "nullplatform/scope-links/${var.cluster_name}/sqs.yaml"
  scope_links_template_url = "https://${var.scope_links_template_bucket}.s3.${local.scope_links_region}.amazonaws.com/${local.scope_links_template_key}"
}

resource "aws_s3_object" "scope_link_template" {
  count = local.scope_links_create ? 1 : 0

  bucket       = var.scope_links_template_bucket
  key          = local.scope_links_template_key
  content_type = "application/x-yaml"

  content = templatefile("${path.module}/templates/scope-link.yaml.tftpl", {
    account_id        = local.account_id
    queue_name_prefix = var.resource_name_prefix
    policies_path     = var.scope_links_policies_path
  })

  lifecycle {
    precondition {
      condition     = var.scope_links_template_bucket != ""
      error_message = "scope_links_template_bucket is required when scope_links_enabled is true"
    }
  }
}

# Service role CloudFormation uses to create and delete the link policies.
resource "aws_iam_role" "scope_links_stack" {
  count = local.scope_links_create ? 1 : 0

  name        = "${local.policies_name_prefix}_sqs_links_cfn_role"
  description = "Used by CloudFormation to create the policy of each aws-sqs link"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "cloudformation.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
        ArnLike      = { "aws:SourceArn" = local.scope_links_stacks_arn }
      }
    }]
  })

  tags = local.iam_default_tags
}

resource "aws_iam_role_policy" "scope_links_stack" {
  count = local.scope_links_create ? 1 : 0

  name = "scope-links"
  role = aws_iam_role.scope_links_stack[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "ManageLinkPolicies"
      Effect = "Allow"
      Action = [
        "iam:CreatePolicy",
        "iam:DeletePolicy",
        "iam:GetPolicy",
        "iam:GetPolicyVersion",
        "iam:ListPolicyVersions",
        "iam:DeletePolicyVersion",
      ]
      Resource = local.scope_links_policies_arn
    }]
  })
}

resource "aws_iam_policy" "scope_links" {
  count = local.scope_links_create ? 1 : 0

  name        = "${local.policies_name_prefix}_sqs_scope_links_policy"
  description = "Ask CloudFormation for the policy of each aws-sqs link and attach it to the scope roles"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "LinkPolicyStacks"
        Effect   = "Allow"
        Action   = ["cloudformation:CreateStack", "cloudformation:DeleteStack", "cloudformation:DescribeStacks", "cloudformation:DescribeStackEvents"]
        Resource = local.scope_links_stacks_arn
      },
      {
        Sid      = "ReadLinkPolicyTemplate"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "arn:aws:s3:::${var.scope_links_template_bucket}/${local.scope_links_template_key}"
      },
      {
        Sid       = "PassStackRoleToCloudFormation"
        Effect    = "Allow"
        Action    = ["iam:PassRole"]
        Resource  = aws_iam_role.scope_links_stack[0].arn
        Condition = { StringEquals = { "iam:PassedToService" = "cloudformation.amazonaws.com" } }
      },
      {
        Sid    = "ReadScopeRoles"
        Effect = "Allow"
        Action = ["iam:GetRole"]
        # IAM checks a role that does not exist by its name alone, without the path.
        Resource = [
          local.scope_links_roles_arn,
          "arn:aws:iam::${local.account_id}:role/${var.scope_roles_name_prefix}-*",
        ]
      },
      {
        Sid      = "ReadLinkPolicies"
        Effect   = "Allow"
        Action   = ["iam:GetPolicy", "iam:ListEntitiesForPolicy"]
        Resource = local.scope_links_policies_arn
      },
      {
        Sid      = "AttachLinkPoliciesToScopeRoles"
        Effect   = "Allow"
        Action   = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
        Resource = local.scope_links_roles_arn
        Condition = {
          StringEquals = { "aws:ResourceTag/managed-by" = var.scope_roles_managed_by }
          ArnLike      = { "iam:PolicyARN" = local.scope_links_policies_arn }
        }
      },
      {
        Sid       = "OnlyTheLinkPolicyTemplate"
        Effect    = "Deny"
        Action    = ["cloudformation:CreateStack"]
        Resource  = "*"
        Condition = { StringNotEquals = { "cloudformation:TemplateUrl" = local.scope_links_template_url } }
      },
      {
        Sid       = "OnlyWithTheStackRole"
        Effect    = "Deny"
        Action    = ["cloudformation:CreateStack"]
        Resource  = "*"
        Condition = { StringNotEquals = { "cloudformation:RoleArn" = aws_iam_role.scope_links_stack[0].arn } }
      },
      {
        Sid       = "NoStackTags"
        Effect    = "Deny"
        Action    = ["cloudformation:CreateStack"]
        Resource  = "*"
        Condition = { Null = { "aws:TagKeys" = "false" } }
      },
      {
        Sid    = "StacksAreNeverChanged"
        Effect = "Deny"
        Action = [
          "cloudformation:UpdateStack",
          "cloudformation:CreateChangeSet",
          "cloudformation:ExecuteChangeSet",
          "cloudformation:SetStackPolicy",
          "cloudformation:ContinueUpdateRollback",
          "cloudformation:RollbackStack",
          "cloudformation:TagResource",
          "cloudformation:UntagResource",
          "cloudformation:CreateStackSet",
          "cloudformation:CreateStackInstances",
          "cloudformation:UpdateStackSet",
          "cloudformation:UpdateStackInstances",
          "cloudformation:CreateGeneratedTemplate",
        ]
        Resource = "*"
      },
      {
        Sid       = "OnlyLinkPolicies"
        Effect    = "Deny"
        Action    = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
        Resource  = "*"
        Condition = { ArnNotLike = { "iam:PolicyARN" = local.scope_links_policies_arn } }
      },
      {
        Sid       = "OnlyRolesTheScopeTemplateCreated"
        Effect    = "Deny"
        Action    = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
        Resource  = "*"
        Condition = { StringNotEquals = { "aws:ResourceTag/managed-by" = var.scope_roles_managed_by } }
      },
      {
        Sid    = "RolesAndPoliciesAreNeverWritten"
        Effect = "Deny"
        Action = [
          "iam:CreateRole",
          "iam:DeleteRole",
          "iam:UpdateRole",
          "iam:TagRole",
          "iam:UntagRole",
          "iam:UpdateAssumeRolePolicy",
          "iam:PutRolePermissionsBoundary",
          "iam:DeleteRolePermissionsBoundary",
          "iam:PutRolePolicy",
          "iam:DeleteRolePolicy",
          "iam:CreatePolicy",
          "iam:CreatePolicyVersion",
          "iam:SetDefaultPolicyVersion",
          "iam:DeletePolicy",
          "iam:DeletePolicyVersion",
          "iam:TagPolicy",
          "iam:UntagPolicy",
        ]
        Resource = "*"
      },
    ]
  })

  tags = local.iam_default_tags
}

resource "aws_iam_role_policy_attachment" "scope_links" {
  count = local.scope_links_create ? 1 : 0

  role       = aws_iam_role.nullplatform_sqs[0].name
  policy_arn = aws_iam_policy.scope_links[0].arn
}
