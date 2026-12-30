################################################################################
# Example: one checklist and one approval action for several services' actions
#
# An NRN holds one approval action per action and dimensions, evaluated by one
# checklist, and every service action is a service:action:create. So the
# actions of all the services an organization gates share one approval action:
# each service suggests its items (checklist_items), and this stack, which
# belongs to the organization, concatenates the ones it wants with its own.
#
# Copy it into the stack of your nullplatform layer and replace vX.Y.Z with the
# release you install. The provider reads its API key from NULLPLATFORM_API_KEY.
################################################################################

terraform {
  required_providers {
    nullplatform = {
      source  = "nullplatform/nullplatform"
      version = ">= 0.0.106"
    }
  }
}

variable "nrn" {
  description = "NRN the approval action applies at: the applications' NRN or one above it."
  type        = string
}

module "sqs_approval_items" {
  # In your stack: git::https://github.com/nullplatform/services-aws-sqs.git//sqs/specs/checklist?ref=vX.Y.Z
  source = "../.."
}

module "service_actions_checklist" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/checklist?ref=v9.30.0"

  nrn         = var.nrn
  name        = "service-actions"
  description = "Service actions that change data."

  definition = {
    execution_trigger = "any_approval"
    # Other services' items go in the same list.
    items = concat(module.sqs_approval_items.checklist_items)
  }
}

module "service_actions_approval" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/action?ref=v9.30.0"

  nrn = var.nrn
  # Without dimensions: the action of a link is matched by its NRN alone.
  action = "service:action:create"

  checklist = {
    specification_id = module.service_actions_checklist.current_version_id
    # A failed checklist waits until the requester cancels or asks for a review.
    on_fail = "pending"
  }
}
