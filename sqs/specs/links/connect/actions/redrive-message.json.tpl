{
  "name": "Redrive message",
  "slug": "redrive-message",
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
          "description": "The message in the dead-letter queue to send back to the queue. The queue's consumers process it again, with a new ID."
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
        "new_message_id",
        "deleted"
      ],
      "properties": {
        "message_id": {
          "type": "string",
          "title": "Message ID"
        },
        "new_message_id": {
          "type": "string",
          "title": "New message ID"
        },
        "deleted": {
          "type": "boolean",
          "title": "Deleted from the dead-letter queue",
          "description": "False: the message was sent and is still in the dead-letter queue too. Sending it again would process it twice."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  }
}
