#!/usr/bin/env bats

load helpers

LINK_ID="7d9e2f10-1234-4abc-9def-0123456789ab"
POLICY_ARN="arn:aws:iam::123456789012:policy/nullplatform/scope-links/sqs-7d9e2f10-1234-4abc-9def-0123456789ab"

# The fake CloudFormation answers describe-stacks with the lines of
# $MOCK_STACK_STATES, one per call, repeating the last one. "none" is a stack
# that does not exist.
setup() {
	setup_mocks
	export CONTEXT
	CONTEXT=$(link_context '{"queue_arn":"arn:aws:sqs:us-west-2:123456789012:np-orders-0f3a6"}' '{}')
	export LINK_ID REGION="us-west-2"
	export SQS_SCOPE_LINK_TEMPLATE_URL="https://example-bucket.s3.us-west-2.amazonaws.com/sqs.yaml"
	export SQS_SCOPE_LINK_STACK_ROLE_ARN="arn:aws:iam::123456789012:role/stack-role"
	export SQS_SCOPE_LINK_POLL_SECONDS=0
	export MOCK_STACK_STATES="$BATS_TEST_TMPDIR/states" MOCK_STACK_CALLS="$BATS_TEST_TMPDIR/calls"
	echo 0 > "$MOCK_STACK_CALLS"
	export MOCK_LINK='{"entity_nrn":"organization=1:account=2:namespace=3:application=4","dimensions":{"environment":"production"}}'
	export MOCK_SCOPES='{"results":[
		{"id":101,"status":"active","dimensions":{"environment":"production","country":"us"}},
		{"id":102,"status":"active","dimensions":{"environment":"development"}},
		{"id":103,"status":"deleted","dimensions":{"environment":"production"}},
		{"id":104,"status":"active","dimensions":{"environment":"production"}}]}'
	export MOCK_ROLE_TAGS='[{"Key":"scope_id","Value":"SCOPE"},{"Key":"managed-by","Value":"nullplatform-scope-roles"}]'

	cat > "$MOCK_BIN/aws" <<'MOCK'
#!/bin/bash
echo "aws $*" >> "$MOCK_LOG"
case "$*" in
	*"cloudformation describe-stacks"*)
		n=$(($(cat "$MOCK_STACK_CALLS") + 1)); echo "$n" > "$MOCK_STACK_CALLS"
		total=$(wc -l < "$MOCK_STACK_STATES" | tr -d ' ')
		[ "$n" -gt "$total" ] && n=$total
		state=$(sed -n "${n}p" "$MOCK_STACK_STATES")
		if [ "$state" = "none" ]; then
			echo "An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id np-scope-link does not exist" >&2
			exit 254
		fi
		echo "$state" ;;
	*"cloudformation describe-stack-events"*)
		echo '{"StackEvents": [{"ResourceStatus": "CREATE_FAILED", "ResourceStatusReason": "Parameter QueueArn failed to satisfy constraint"}]}' ;;
	*"cloudformation create-stack"*)
		if [ -n "${MOCK_CREATE_STACK_ERROR:-}" ]; then echo "$MOCK_CREATE_STACK_ERROR" >&2; exit 254; fi
		echo '{"StackId": "id"}' ;;
	*"kms describe-key"*) echo "arn:aws:kms:us-west-2:123456789012:key/11111111-2222-3333-4444-555555555555" ;;
	*"iam get-role"*)
		name=$(echo "$*" | sed -n 's/.*--role-name \([^ ]*\).*/\1/p')
		scope="${name##*-}"
		case " ${MOCK_MISSING_ROLES:-} " in *" $scope "*)
			echo "An error occurred (NoSuchEntity) when calling the GetRole operation: The role cannot be found." >&2
			exit 254 ;;
		esac
		if [ -n "${MOCK_GET_ROLE_ERROR:-}" ]; then echo "$MOCK_GET_ROLE_ERROR" >&2; exit 254; fi
		echo "{\"Role\": {\"RoleName\": \"$name\", \"Tags\": ${MOCK_ROLE_TAGS//SCOPE/$scope}}}" ;;
	*"iam list-entities-for-policy"*) echo '["nullplatform-scopes-101", "nullplatform-scopes-900"]' ;;
esac
exit 0
MOCK
	cat > "$MOCK_BIN/np" <<'MOCK'
#!/bin/bash
echo "np $*" >> "$MOCK_LOG"
case "$*" in
	"link read"*) echo "$MOCK_LINK" ;;
	"scope list"*) echo "$MOCK_SCOPES" ;;
	*) echo "{}" ;;
esac
exit 0
MOCK
	chmod +x "$MOCK_BIN"/*
}

stack() {
	jq -cn --arg status "$1" --arg policy "$POLICY_ARN" '{Stacks: [{StackStatus: $status, Outputs: [{OutputKey: "PolicyArn", OutputValue: $policy}]}]}'
}

states() {
	printf '%s\n' "$@" > "$MOCK_STACK_STATES"
}

@test "creates the link policy from the template, with the service role, the link and its queue" {
	states none "$(stack CREATE_IN_PROGRESS)" "$(stack CREATE_COMPLETE)"
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$(cat "$MOCK_LOG")" "aws cloudformation create-stack --stack-name np-scope-link-$LINK_ID --region us-west-2 --template-url https://example-bucket.s3.us-west-2.amazonaws.com/sqs.yaml --role-arn arn:aws:iam::123456789012:role/stack-role --parameters ParameterKey=LinkId,ParameterValue=$LINK_ID ParameterKey=QueueArn,ParameterValue=arn:aws:sqs:us-west-2:123456789012:np-orders-0f3a6 ParameterKey=KmsKeyArn,ParameterValue= --capabilities CAPABILITY_NAMED_IAM"
}

@test "attaches the policy to the role of each active scope whose dimensions include the link's" {
	states "$(stack CREATE_COMPLETE)"
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$(cat "$MOCK_LOG")" "np scope list --application-id 4 "
	assert_contains "$(cat "$MOCK_LOG")" "aws iam attach-role-policy --role-name nullplatform-scopes-101 --policy-arn $POLICY_ARN"
	assert_contains "$(cat "$MOCK_LOG")" "aws iam attach-role-policy --role-name nullplatform-scopes-104 --policy-arn $POLICY_ARN"
	assert_not_contains "$(cat "$MOCK_LOG")" "nullplatform-scopes-102"
	assert_not_contains "$(cat "$MOCK_LOG")" "nullplatform-scopes-103"
}

@test "a link with no dimensions reaches every active scope" {
	states "$(stack CREATE_COMPLETE)"
	export MOCK_LINK='{"entity_nrn":"organization=1:account=2:namespace=3:application=4","dimensions":{}}'
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$(cat "$MOCK_LOG")" "attach-role-policy --role-name nullplatform-scopes-102"
	assert_not_contains "$(cat "$MOCK_LOG")" "nullplatform-scopes-103"
}

@test "writes the region to the link and no access key" {
	states "$(stack CREATE_COMPLETE)"
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$(cat "$MOCK_LOG")" "np link patch --id $LINK_ID --body {\"attributes\":{\"aws_region\":\"us-west-2\"}}"
	assert_not_contains "$(cat "$MOCK_LOG")" "access_key"
}

@test "reuses a policy stack that is already complete" {
	states "$(stack CREATE_COMPLETE)"
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_not_contains "$(cat "$MOCK_LOG")" "create-stack"
}

@test "removes a stack left from a failed attempt and creates it again" {
	states "$(stack ROLLBACK_COMPLETE)" "$(stack DELETE_IN_PROGRESS)" none "$(stack CREATE_COMPLETE)"
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$(cat "$MOCK_LOG")" "aws cloudformation delete-stack --stack-name np-scope-link-$LINK_ID"
	assert_contains "$(cat "$MOCK_LOG")" "aws cloudformation create-stack"
}

@test "skips a scope that has no role yet" {
	states "$(stack CREATE_COMPLETE)"
	export MOCK_MISSING_ROLES="101"
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$captured_stderr" "Scope 101 has no role nullplatform-scopes-101 yet: skipped."
	assert_not_contains "$(cat "$MOCK_LOG")" "attach-role-policy --role-name nullplatform-scopes-101"
	assert_contains "$(cat "$MOCK_LOG")" "attach-role-policy --role-name nullplatform-scopes-104"
}

@test "skips a role that does not carry the tags of the scope's role" {
	states "$(stack CREATE_COMPLETE)"
	export MOCK_ROLE_TAGS='[{"Key":"scope_id","Value":"SCOPE"}]'
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$captured_stderr" "Role nullplatform-scopes-101 does not carry the tags of the role of scope 101: skipped."
	assert_not_contains "$(cat "$MOCK_LOG")" "attach-role-policy"
	assert_contains "$captured_stderr" "WARNING: no scope of the application has a role to attach the link to."
}

@test "fails when a role cannot be read" {
	states "$(stack CREATE_COMPLETE)"
	export MOCK_GET_ROLE_ERROR="An error occurred (AccessDenied) when calling the GetRole operation"
	run_script link_scope_roles
	[ "$status" -ne 0 ]
	assert_contains "$captured_stderr" "ERROR: could not read role nullplatform-scopes-101"
	assert_not_contains "$(cat "$MOCK_LOG")" "np link patch"
}

@test "fails with the reason CloudFormation gave when the stack does not complete" {
	states none "$(stack ROLLBACK_COMPLETE)"
	run_script link_scope_roles
	[ "$status" -ne 0 ]
	assert_contains "$captured_stderr" "ERROR: stack np-scope-link-$LINK_ID ended as ROLLBACK_COMPLETE: Parameter QueueArn failed to satisfy constraint"
	assert_not_contains "$(cat "$MOCK_LOG")" "attach-role-policy"
}

@test "fails when the stack cannot be created" {
	states none
	export MOCK_CREATE_STACK_ERROR="An error occurred (AccessDenied) when calling the CreateStack operation"
	run_script link_scope_roles
	[ "$status" -ne 0 ]
	assert_contains "$captured_stderr" "ERROR: could not create stack np-scope-link-$LINK_ID"
}

@test "fails without the service role or the queue" {
	states none
	SQS_SCOPE_LINK_STACK_ROLE_ARN="" run_script link_scope_roles
	[ "$status" -ne 0 ]
	assert_contains "$captured_stderr" "ERROR: SQS_SCOPE_LINK_STACK_ROLE_ARN is not set."

	CONTEXT=$(link_context '{}' '{}') run_script link_scope_roles
	[ "$status" -ne 0 ]
	assert_contains "$captured_stderr" "ERROR: the service has no queue_arn attribute yet."
}

@test "an encrypted queue passes the key by its ARN" {
	states none "$(stack CREATE_COMPLETE)"
	CONTEXT=$(link_context '{"queue_arn":"arn:aws:sqs:us-west-2:123456789012:np-orders-0f3a6","encryption_key_type":"sse-kms","kms_key_arn":"alias/orders"}' '{}')
	run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$(cat "$MOCK_LOG")" "aws kms describe-key --key-id alias/orders"
	assert_contains "$(cat "$MOCK_LOG")" "ParameterKey=KmsKeyArn,ParameterValue=arn:aws:kms:us-west-2:123456789012:key/11111111-2222-3333-4444-555555555555"
}

@test "remove detaches the policy from every role that has it and deletes the stack" {
	states "$(stack CREATE_COMPLETE)" "$(stack DELETE_IN_PROGRESS)" none
	LINK_SCOPE_ROLES_ACTION=remove run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$(cat "$MOCK_LOG")" "aws iam list-entities-for-policy --policy-arn $POLICY_ARN --entity-filter Role"
	assert_contains "$(cat "$MOCK_LOG")" "aws iam detach-role-policy --role-name nullplatform-scopes-101 --policy-arn $POLICY_ARN"
	assert_contains "$(cat "$MOCK_LOG")" "aws iam detach-role-policy --role-name nullplatform-scopes-900 --policy-arn $POLICY_ARN"
	assert_contains "$(cat "$MOCK_LOG")" "aws cloudformation delete-stack --stack-name np-scope-link-$LINK_ID"
	assert_not_contains "$(cat "$MOCK_LOG")" "np scope list"
}

@test "remove does nothing for a link that has no policy stack" {
	states none
	LINK_SCOPE_ROLES_ACTION=remove run_script link_scope_roles
	[ "$status" -eq 0 ]
	assert_contains "$captured_stdout" "has no policy stack: nothing to remove."
	assert_not_contains "$(cat "$MOCK_LOG")" "delete-stack"
}

@test "remove fails when the stack cannot be deleted" {
	states "$(stack CREATE_COMPLETE)" "$(stack DELETE_FAILED)"
	LINK_SCOPE_ROLES_ACTION=remove run_script link_scope_roles
	[ "$status" -ne 0 ]
	assert_contains "$captured_stderr" "ERROR: stack np-scope-link-$LINK_ID could not be deleted (DELETE_FAILED)"
}
