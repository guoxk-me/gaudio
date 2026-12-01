export function settingsWithChanges<Settings extends object>(
  currentSettings: Settings,
  settingChanges: object,
): Settings {
  return mergeSettingRecords(
    currentSettings as Record<string, unknown>,
    settingChanges as Record<string, unknown>,
  ) as Settings
}

function mergeSettingRecords(
  currentSettings: Record<string, unknown>,
  settingChanges: Record<string, unknown>,
): Record<string, unknown> {
  const mergedSettings: Record<string, unknown> = { ...currentSettings }
  for (const [settingName, settingChange] of Object.entries(settingChanges)) {
    mergedSettings[settingName] = applySettingChange(mergedSettings[settingName], settingChange)
  }
  return mergedSettings
}

function applySettingChange(currentSetting: unknown, settingChange: unknown): unknown {
  // AI modified: arrays replace earlier settings and own their contents; vendor callbacks and instances retain identity.
  if (Array.isArray(settingChange)) {
    return settingChange.map((entry: unknown) => applySettingChange(undefined, entry))
  }
  return isMergeableSettingRecord(settingChange)
    ? mergeSettingRecords(isMergeableSettingRecord(currentSetting) ? currentSetting : {}, settingChange)
    : settingChange
}

function isMergeableSettingRecord(setting: unknown): setting is Record<string, unknown> {
  if (typeof setting !== 'object' || setting === null || Array.isArray(setting)) {
    return false
  }
  const prototype = Object.getPrototypeOf(setting)
  return prototype === Object.prototype || prototype === null
}
