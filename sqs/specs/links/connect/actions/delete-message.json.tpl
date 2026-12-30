{
  "name": "Delete message",
  "slug": "delete-message",
  "type": "custom",
  "annotations": {
    "execution": "sync",
    "persist_result": true,
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "message_id"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/message_id"
          }
        ]
      },
      "properties": {
        "message_id": {
          "type": "string",
          "title": "Message ID",
          "pattern": "^[A-Za-z0-9-]{1,100}$",
          "description": "The message in the dead-letter queue to delete. It cannot be recovered."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "message_id",
        "deleted"
      ],
      "properties": {
        "message_id": {
          "type": "string",
          "title": "Message ID"
        },
        "deleted": {
          "type": "boolean",
          "title": "Deleted"
        }
      },
      "additionalProperties": false
    },
    "values": {}
  }
}
