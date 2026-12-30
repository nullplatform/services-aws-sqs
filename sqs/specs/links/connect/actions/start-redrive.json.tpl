{
  "name": "Start redrive",
  "slug": "start-redrive",
  "type": "custom",
  "annotations": {
    "execution": "sync",
    "persist_result": true,
    "timeout_ms": 15000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/max_per_second"
          }
        ]
      },
      "properties": {
        "max_per_second": {
          "type": "integer",
          "title": "Messages per second",
          "minimum": 1,
          "maximum": 50,
          "default": 10,
          "description": "The most messages SQS sends back each second. It sends back everything the dead-letter queue holds when this runs. The queue's consumers process every one of them again, and one that keeps failing goes round again until the redrive is stopped."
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
        "approximate_to_move",
        "started_at"
      ],
      "properties": {
        "approximate_to_move": {
          "type": "integer",
          "title": "Messages to send back",
          "minimum": 0
        },
        "started_at": {
          "type": "string",
          "title": "Started at"
        }
      },
      "additionalProperties": false
    },
    "values": {}
  }
}
