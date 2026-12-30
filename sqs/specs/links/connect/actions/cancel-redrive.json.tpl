{
  "name": "Cancel redrive",
  "slug": "cancel-redrive",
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
        "elements": []
      },
      "properties": {},
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "approximate_moved"
      ],
      "properties": {
        "approximate_moved": {
          "type": "integer",
          "title": "Messages already sent back",
          "minimum": 0
        }
      },
      "additionalProperties": false
    },
    "values": {}
  }
}
