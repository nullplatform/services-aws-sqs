################################################################################
# aws-sqs service: suggested approval checklist items
#
# An optional catalog of checklist items for the queue console's changes, in the
# item format of a checklist specification's definition.items. The service runs
# without it: a checklist is the organization's policy, so the organization
# picks the items it wants and composes its own checklist. The module creates
# nothing, no checklist specification and no approval action: an NRN holds one
# approval action per action and dimensions, evaluated by one checklist, so the
# organization's stack concatenates these items with other services' and its own.
#
# Every id starts with "sqs_" and every item applies only to its own action slug,
# so the list can be concatenated with other services' items without a clash.
# cancel-redrive has no item on purpose: stopping a redrive has to be quick.
################################################################################

locals {
  checklist_items = [
    {
      id          = "sqs_confirm_redrive_message"
      type        = "manual"
      behavior    = "gate"
      severity    = var.severity
      title       = "Confirm the message can be processed again"
      description = "The message goes back to its queue and the application processes it again. Check that what made it fail is fixed, and that processing it twice does no harm."
      applies_when = {
        "action_specification.slug" = "redrive-message"
      }
    },
    {
      id          = "sqs_confirm_delete_message"
      type        = "manual"
      behavior    = "gate"
      severity    = var.severity
      title       = "Confirm the message can be deleted"
      description = "The message is deleted from the dead-letter queue and cannot be recovered. Check its ID in the request before approving."
      applies_when = {
        "action_specification.slug" = "delete-message"
      }
    },
    {
      id          = "sqs_confirm_start_redrive"
      type        = "manual"
      behavior    = "gate"
      severity    = var.severity
      title       = "Confirm every dead letter can be processed again"
      description = "Everything the dead-letter queue holds when this runs goes back to its queue, up to 10,000 messages in 24 hours, and the application processes each one again. How many that is is not in the request: look at the queue in the console before you approve. It can run until 7 days after it was asked for, and there may be more by then. Check that what made them fail is fixed: a message that fails again goes round until someone stops it. Check that the application and what it calls can take the load. The speed is in the request, in messages a second (10 when it is not)."
      applies_when = {
        "action_specification.slug" = "start-redrive"
      }
    },
  ]
}
