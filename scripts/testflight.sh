#!/usr/bin/env bash
# Archive the watch app and upload it to App Store Connect for TestFlight.
#
#   scripts/testflight.sh
#
# Uses your team ID, bundle ID prefix and relay from Config/Local.xcconfig (see README →
# "Building your own copy").
#
# Needs: Xcode signed in to the Apple ID with your paid developer team
# (Xcode → Settings → Accounts), and an app record in App Store Connect with
# your bundle ID prefix as its bundle ID (platform: iOS). A watch-only app ships inside a
# small iOS container (the AgentOverwatchContainer target) that's never shown
# on the iPhone; that container is what App Store Connect sees.
# Signing is automatic: Xcode registers the app IDs, App Group and Push capability.
set -euo pipefail
cd "$(dirname "$0")/.."

TEAM_ID="$(xcodebuild -showBuildSettings -project AgentOverwatch.xcodeproj -scheme AgentOverwatchContainer 2>/dev/null | awk -F' = ' '/ DEVELOPMENT_TEAM = /{print $2; exit}')"
if [ -z "$TEAM_ID" ]; then
  echo "No team ID: set OVERWATCH_TEAM_ID in Config/Local.xcconfig (copy Config/Local.example.xcconfig)." >&2
  exit 1
fi
BUILD_DIR="build/release"
ARCHIVE="$BUILD_DIR/AgentOverwatch.xcarchive"
BUILD_NUMBER="$(date +%Y%m%d%H%M)" # must increase with every upload

rm -rf "$ARCHIVE"
xcodebuild archive \
  -project AgentOverwatch.xcodeproj -scheme AgentOverwatchContainer -configuration Release \
  -destination "generic/platform=iOS" -archivePath "$ARCHIVE" \
  -allowProvisioningUpdates \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER"

sed "s|</dict>|	<key>teamID</key><string>$TEAM_ID</string>\n</dict>|" scripts/ExportOptions.plist > "$BUILD_DIR/ExportOptions.plist"
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE" -exportOptionsPlist "$BUILD_DIR/ExportOptions.plist" \
  -exportPath "$BUILD_DIR/export" -allowProvisioningUpdates

echo
echo "Uploaded build $BUILD_NUMBER. It shows up in App Store Connect → TestFlight after processing (usually 10–30 min)."
echo "Then install it from the TestFlight app on your iPhone; the watch app installs with it."
