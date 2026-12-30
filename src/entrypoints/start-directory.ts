/**
 * Moves to the directory that action.yml's script ran in. The script starts Bun in the
 * action's own directory, because Bun takes settings from the one it starts in. Import
 * this before the action's other modules.
 */
const directory = process.env.ACTION_START_DIRECTORY;
delete process.env.ACTION_START_DIRECTORY;
if (directory) process.chdir(directory);
