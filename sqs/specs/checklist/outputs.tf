output "checklist_items" {
  description = "Checklist items for redrive-message, delete-message and start-redrive, in the format of a checklist specification's definition.items. Concatenate them with other services' items into the definition of tofu-modules' nullplatform/approvals/checklist."
  value       = local.checklist_items
}
