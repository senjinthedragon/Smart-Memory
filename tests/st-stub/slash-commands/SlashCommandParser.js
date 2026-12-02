// Fake of SillyTavern's slash command parser: records what was registered.
export const SlashCommandParser = {
  commands: [],
  addCommandObject(command) {
    this.commands.push(command);
  },
};
