// Written by `kodel plugin types` from kodel-plugin.json: do not edit, run it again after a change.
// In plugin.ts: import type manifest from "./kodel-plugin.js";  ...  satisfies KodelPlugin<typeof manifest>
declare const manifest: {
  readonly "id": "weather";
  readonly "version": "0.1.0";
  readonly "api": 2;
  readonly "entry": "plugin.ts";
  readonly "permissions": {
    readonly "network": readonly [
      "api.weather.example.com",
    ];
  };
  readonly "options": {
    readonly "type": "object";
    readonly "properties": {
      readonly "token": {
        readonly "type": "string";
        readonly "secret": true;
        readonly "title": "API token";
      };
      readonly "units": {
        readonly "type": "string";
        readonly "enum": readonly [
          "metric",
          "imperial",
        ];
        readonly "default": "metric";
      };
    };
    readonly "required": readonly [
      "token",
    ];
  };
  readonly "tools": readonly [
    {
      readonly "name": "forecast";
      readonly "description": "The weather forecast for a city for the next days.";
      readonly "read_only": true;
      readonly "input": {
        readonly "type": "object";
        readonly "required": readonly [
          "city",
        ];
        readonly "properties": {
          readonly "city": {
            readonly "type": "string";
          };
          readonly "days": {
            readonly "type": "integer";
            readonly "minimum": 1;
            readonly "maximum": 7;
            readonly "default": 3;
          };
        };
      };
    },
  ];
};
export default manifest;
