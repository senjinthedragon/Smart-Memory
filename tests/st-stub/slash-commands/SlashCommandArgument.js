// Fake of SillyTavern's slash command argument classes.
export const ARGUMENT_TYPE = new Proxy({}, { get: (_target, name) => String(name) });
export class SlashCommandArgument {
  static fromProps(props) {
    return Object.assign(new SlashCommandArgument(), props);
  }
}
export class SlashCommandNamedArgument {
  static fromProps(props) {
    return Object.assign(new SlashCommandNamedArgument(), props);
  }
}
