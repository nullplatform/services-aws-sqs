#!/usr/bin/env bats

load helpers

setup() {
	setup_mocks
	LOCALS="$SERVICE_PATH/specs/requirements/aws/locals.tf"
}

@test "listing the state bucket is not restricted by prefix: HeadBucket and the S3 backend list without the service prefix" {
	run grep -n 's3:prefix' "$LOCALS"
	[ "$status" -ne 0 ]
	assert_contains "$(grep -A3 'ListStateBucket' "$LOCALS")" '"s3:ListBucket"'
}

@test "reading and writing state objects stays under services/sqs/" {
	assert_contains "$(grep -A12 'ManageStateObjects' "$LOCALS")" 'services/sqs/*'
}

# --- links through the role of each scope ---

@test "the link policy template allows the queue actions of a link on the link's queue only" {
	local template="$SERVICE_PATH/specs/requirements/aws/templates/scope-link.yaml.tftpl"
	assert_contains "$(grep -A9 'Sid: UseQueue$' "$template")" "Resource: !Ref QueueArn"
	run grep -n 'sqs:\*\|Resource: "\*"\|sqs:PurgeQueue\|sqs:SetQueueAttributes\|sqs:AddPermission\|sqs:DeleteQueue' "$template"
	[ "$status" -ne 0 ]
}

@test "the link policy template takes one queue of the account under the managed prefix, with no wildcard" {
	local pattern
	pattern=$(grep -A2 '^  QueueArn:' "$SERVICE_PATH/specs/requirements/aws/templates/scope-link.yaml.tftpl" | sed -n 's/.*AllowedPattern: "\(.*\)"/\1/p' \
		| sed 's/\${account_id}/123456789012/; s/\${queue_name_prefix}/np-/; s/\\\\/\\/g')
	[[ "arn:aws:sqs:us-east-1:123456789012:np-orders" =~ $pattern ]]
	[[ "arn:aws:sqs:us-east-1:123456789012:np-orders.fifo" =~ $pattern ]]
	[[ ! "arn:aws:sqs:us-east-1:123456789012:np-*" =~ $pattern ]]
	[[ ! "arn:aws:sqs:us-east-1:123456789012:orders" =~ $pattern ]]
	[[ ! "arn:aws:sqs:us-east-1:999999999999:np-orders" =~ $pattern ]]
	[[ ! "*" =~ $pattern ]]
}

@test "the link policy template takes no key, or one key of the account by its id" {
	local pattern
	pattern=$(grep -A3 '^  KmsKeyArn:' "$SERVICE_PATH/specs/requirements/aws/templates/scope-link.yaml.tftpl" | sed -n 's/.*AllowedPattern: "\(.*\)"/\1/p' \
		| sed 's/\${account_id}/123456789012/')
	[[ "" =~ $pattern ]]
	[[ "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555" =~ $pattern ]]
	[[ "arn:aws:kms:us-east-1:123456789012:key/mrk-0123456789abcdef0123456789abcdef" =~ $pattern ]]
	[[ ! "arn:aws:kms:us-east-1:123456789012:key/*" =~ $pattern ]]
	[[ ! "arn:aws:kms:us-east-1:123456789012:alias/orders" =~ $pattern ]]
	[[ ! "arn:aws:kms:us-east-1:999999999999:key/11111111-2222-3333-4444-555555555555" =~ $pattern ]]
}

@test "stacks are created only from the link template and with its service role, and never changed" {
	local links="$SERVICE_PATH/specs/requirements/aws/scope_links.tf"
	assert_contains "$(grep -B1 -A5 '"cloudformation:TemplateUrl"' "$links")" 'Effect    = "Deny"'
	assert_contains "$(grep -B1 -A5 '"cloudformation:RoleArn"' "$links")" 'Effect    = "Deny"'
	assert_contains "$(grep -B12 '"cloudformation:UpdateStack"' "$links")" 'Effect = "Deny"'
}

@test "policies are attached only under the links path and only to roles the scope role template made" {
	local links="$SERVICE_PATH/specs/requirements/aws/scope_links.tf"
	assert_contains "$(cat "$links")" '"iam:PolicyARN"'
	assert_contains "$(cat "$links")" '"aws:ResourceTag/managed-by"'
	run grep -n '"iam:CreateRole",\|"iam:PutRolePolicy",\|"iam:CreatePolicy",' "$links"
	[ "$status" -eq 0 ]
	assert_contains "$(grep -B8 '"iam:CreateRole",' "$links")" 'Effect = "Deny"'
}
