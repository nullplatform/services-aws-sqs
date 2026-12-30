# The items this module exports: unique ids with the sqs_ prefix, the fields of a
# checklist specification's items, and each item applying only to its own action
# slug. The module has no provider: nothing reaches an API.
# Run with `tofu init -backend=false && tofu test`.

run "one_manual_gate_per_change" {
  command = plan

  assert {
    condition = { for item in output.checklist_items : item.id => item.applies_when } == {
      sqs_confirm_redrive_message = { "action_specification.slug" = "redrive-message" }
      sqs_confirm_delete_message  = { "action_specification.slug" = "delete-message" }
      sqs_confirm_start_redrive   = { "action_specification.slug" = "start-redrive" }
    }
    error_message = "each change has its own item, which applies to its slug alone; reads and cancel-redrive have none"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : item.type == "manual" && item.behavior == "gate" && item.severity == "major"])
    error_message = "a person confirms each change; major by default"
  }
}

run "items_have_the_item_fields" {
  command = plan

  assert {
    condition = alltrue([
      for item in output.checklist_items : toset(keys(item)) == toset(["id", "type", "behavior", "severity", "title", "description", "applies_when"])
    ])
    error_message = "every item has id, type, behavior, severity, title, description and applies_when"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : can(regex("^sqs_[a-z0-9_]{0,60}$", item.id))])
    error_message = "an item id is sqs_ and up to 60 lowercase letters, digits or underscores"
  }
}

run "severity_reaches_every_item" {
  command = plan

  variables {
    severity = "critical"
  }

  assert {
    condition     = alltrue([for item in output.checklist_items : item.severity == "critical"])
    error_message = "severity is the severity of the three items"
  }
}

run "unknown_severity_is_refused" {
  command = plan

  variables {
    severity = "high"
  }

  expect_failures = [var.severity]
}
