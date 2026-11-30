# Expo Config Plugin for react-native-nitro-sound

This plugin automatically configures your Expo project for using react-native-nitro-sound.

Requires Expo SDK 50 or newer.

## What it does

### Android
- Adds required permissions to AndroidManifest.xml:
  - `android.permission.RECORD_AUDIO`
  - `android.permission.WRITE_EXTERNAL_STORAGE`
  - `android.permission.READ_EXTERNAL_STORAGE`

### iOS
- Adds `NSMicrophoneUsageDescription` to Info.plist

## Usage

In your `app.json` or `app.config.js`:

```json
{
  "expo": {
    "plugins": [
      "react-native-nitro-sound"
    ]
  }
}
```

Or with custom microphone permission text:

```json
{
  "expo": {
    "plugins": [
      [
        "react-native-nitro-sound",
        {
          "microphonePermissionText": "This app needs access to your microphone to record audio messages."
        }
      ]
    ]
  }
}
```

## Build

To build the plugin:

```bash
# From the repository root
yarn install --immutable
yarn build:plugin
```

`yarn prepare` also builds it, so `plugin/build` is part of every published package.
