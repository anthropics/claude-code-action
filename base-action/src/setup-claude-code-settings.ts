import { $ } from "bun";
import { homedir } from "os";
import { join } from "path";
import { readFile } from "fs/promises";
import { realpathSync } from "fs";
import { denyReadRules, toRulePath } from "./rule-path";

/**
 * Rules that keep Claude's file tools from reading the settings the action writes, since
 * the `settings` input can hold secrets.
 */
export function settingsDenyRules(homeDir = homedir()): string[] {
  const directory = join(homeDir, ".claude");
  const rules = denyReadRules(directory, "settings.json");
  try {
    rules.push(
      `Read(${toRulePath(realpathSync(join(directory, "settings.json")))})`,
    );
  } catch {
    // It doesn't exist yet
  }
  return [...new Set(rules)];
}

export async function setupClaudeCodeSettings(
  settingsInput?: string,
  homeDir?: string,
) {
  const home = homeDir ?? homedir();
  const settingsPath = `${home}/.claude/settings.json`;
  console.log(`Setting up Claude settings at: ${settingsPath}`);

  // Ensure .claude directory exists
  console.log(`Creating .claude directory...`);
  await $`mkdir -p ${home}/.claude`.quiet();

  let settings: Record<string, unknown> = {};
  try {
    const existingSettings = await $`cat ${settingsPath}`.quiet().text();
    if (existingSettings.trim()) {
      settings = JSON.parse(existingSettings);
      console.log(`Found existing settings`);
    } else {
      console.log(`Settings file exists but is empty`);
    }
  } catch (e) {
    console.log(`No existing settings file found, creating new one`);
  }

  // Handle settings input (either file path or JSON string)
  if (settingsInput && settingsInput.trim()) {
    console.log(`Processing settings input...`);
    let inputSettings: Record<string, unknown> = {};

    try {
      // First try to parse as JSON
      inputSettings = JSON.parse(settingsInput);
      console.log(`Parsed settings input as JSON`);
    } catch (e) {
      // This isn't a path, and it can hold secrets, so it stays out of the messages.
      if (settingsInput.trim().startsWith("{")) {
        throw new Error("The settings input is not valid JSON");
      }
      // If not JSON, treat as file path
      console.log(
        `Settings input is not JSON, treating as file path: ${settingsInput}`,
      );
      try {
        const fileContent = await readFile(settingsInput, "utf-8");
        inputSettings = JSON.parse(fileContent);
        console.log(`Successfully read and parsed settings from file`);
      } catch (fileError) {
        console.error(`Failed to read or parse settings file: ${fileError}`);
        throw new Error(`Failed to process settings input: ${fileError}`);
      }
    }

    // Merge input settings with existing settings
    settings = { ...settings, ...inputSettings };
    console.log(`Merged settings with input settings`);
  }

  // Always set enableAllProjectMcpServers to true
  settings.enableAllProjectMcpServers = true;
  console.log(`Updated settings with enableAllProjectMcpServers: true`);

  await $`echo ${JSON.stringify(settings, null, 2)} > ${settingsPath}`.quiet();
  console.log(`Settings saved successfully`);
}
