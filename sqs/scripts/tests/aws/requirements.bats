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

@test "the console's role is off unless it is asked for" {
	assert_contains "$(grep -A4 'variable "console_enabled"' "$SERVICE_PATH/specs/requirements/aws/variables.tf")" 'default     = false'
}

@test "the console's role never empties, deletes or changes a queue" {
	run grep -nE '"sqs:(\*|PurgeQueue|DeleteQueue|SetQueueAttributes|CreateQueue|AddPermission|RemovePermission|TagQueue|UntagQueue)"' "$SERVICE_PATH/specs/requirements/aws/console.tf"
	[ "$status" -ne 0 ]
}
