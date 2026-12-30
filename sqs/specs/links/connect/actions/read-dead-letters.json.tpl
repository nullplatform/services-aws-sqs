{
  "name": "Read dead letters",
  "slug": "read-dead-letters",
  "type": "custom",
  "annotations": {
    "execution": "sync",
    "persist_result": false,
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "limit"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/limit"
          }
        ]
      },
      "properties": {
        "limit": {
          "type": "integer",
          "title": "Messages",
          "enum": [
            10,
            25,
            50
          ],
          "default": 10,
          "description": "How many messages to read at most. Each one is hidden for up to 30 seconds and its receive count goes up by one."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [
        "sealed"
      ],
      "additionalProperties": false,
      "properties": {
        "sealed": {
          "type": "object",
          "title": "Sealed result",
          "description": "The result (or the error, with its details) encrypted to the reply_key of the browser tab that asked: X25519 + HKDF-SHA256 + AES-256-GCM, v1. Only that tab can open it.",
          "required": [
            "v",
            "epk",
            "iv",
            "ct"
          ],
          "additionalProperties": false,
          "properties": {
            "v": {
              "type": "integer",
              "const": 1
            },
            "epk": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{43}$"
            },
            "iv": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{16}$"
            },
            "ct": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]+$"
            }
          }
        }
      }
    },
    "values": {}
  }
}
