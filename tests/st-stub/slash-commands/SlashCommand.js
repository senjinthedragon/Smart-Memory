// Fake of SillyTavern's slash command class.
export class SlashCommand {
  static fromProps(props) {
    return Object.assign(new SlashCommand(), props);
  }
}
