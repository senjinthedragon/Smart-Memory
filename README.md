# Smart Memory

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](https://github.com/senjinthedragon/Smart-Memory/blob/main/LICENSE)
[![Author: Senjin the Dragon](https://img.shields.io/badge/Author-Senjin_the_Dragon-gold.svg)](https://github.com/senjinthedragon)

Give your AI a memory that lasts. Smart Memory is a SillyTavern extension that quietly works in the background, keeping your AI oriented in long stories, aware of what happened this session, and grounded in facts it has learned across every previous chat with a character - even after weeks away.

It runs automatically. You don't have to do anything special. Just chat, and it takes care of the rest.

Both 1:1 chats and group chats are supported. In group chats, each character gets their own independent memory store and receives their own memories before they respond. A character selector in the settings panel lets you switch between group members to view and manage each character's memories, profiles, and entity registry independently.

_This is an independent extension for SillyTavern and is not affiliated with the SillyTavern development team._

<table style="border: none;">
  <tr>
    <td align="center" style="border: none;">
      <img src="https://raw.githubusercontent.com/senjinthedragon/Smart-Memory/dev/assets/smart-memory1.webp" alt="Smart Memory extension panel" /><br/>
      <em>The extension panel</em>
    </td>
    <td align="center" valign="top" style="border: none;">
      <img src="https://raw.githubusercontent.com/senjinthedragon/Smart-Memory/dev/assets/smart-memory2.webp" alt="Session memory list" /><br/>
      <em>Session memories</em>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center" style="border: none;">
      <img src="https://raw.githubusercontent.com/senjinthedragon/Smart-Memory/dev/assets/smart-memory3.webp" alt="Entity and memory force graph" /><br/>
      <em>Entity and memory graph - hover any node to inspect it</em>
    </td>
  </tr>
</table>

## Project Status

With version 2.0, Smart Memory is feature complete. It does what it set out to do. From here on it is maintained, not extended:

- **Yes:** bug fixes, and updates that keep it working with new versions of SillyTavern.
- **No:** new features. Feature requests are no longer taken up.

Smart Memory stays free and open source under the AGPL-3.0. If you want to take it somewhere new, you are welcome to fork it.

## ☕ Support the Developer

I'm a solo developer building tools to make AI roleplay better for everyone. Smart Memory is maintained in my free time, and as I'm currently navigating some financial challenges, any support means a lot.

If this extension adds something to your stories, please consider:

- **[Sponsoring me on GitHub](https://github.com/sponsors/senjinthedragon)**
- **[Buying me a coffee on Ko-fi](https://ko-fi.com/senjinthedragon)**
- **Bitcoin:** `bc1qjsaqw6rjcmhv6ywv2a97wfd4zxnae3ncrn8mf9`
- **Starring this repository** to help others find it.

## Finding Your Way Around

This page is long because Smart Memory does a lot. You do not need to read all of it.

- **Just want it to work?** [Installation](#installation) and [Quick Start](#quick-start) are enough.
- **Want to know what it is doing?** Read [What It Does](#what-it-does).
- **Picking a model, or is it slow?** See [Recommended Setup](#recommended-setup).
- **Want to correct or steer something by hand?** See [Manual Operations](#manual-operations).
- **Looking up one setting?** Everything from [Reference](#reference) down is for looking things up. The [Advanced](#advanced) section at the very end is for tinkerers. Nothing in it is needed for normal use.

## Installation

- In SillyTavern, open the **Extensions** menu (the stack of cubes icon)
- Click **Install extension**
- Paste: `https://github.com/senjinthedragon/Smart-Memory`
- Click **Install just for me** (or for all users if you're on a shared server)

Restart SillyTavern. **Smart Memory** will appear in your Extensions panel.

## Quick Start

After installing, there are three things to look at before your first session. It takes a few minutes.

### 1. Pick a memory LLM

Smart Memory needs a language model to do its work - summarizing, extracting facts, generating recaps. It runs this separately from your main roleplay model so the two don't compete. Open the extension panel, scroll down to **Configuration**, and set the **Memory LLM** to whichever source fits your setup. See [Recommended Local Models](#recommended-local-models) for what to run locally, and [Memory LLM](#memory-llm) for what each source is.

### 2. Set up semantic embeddings (optional but recommended)

Embeddings let Smart Memory compare memories by meaning rather than exact wording, which catches far more duplicates and keeps your memory lists clean. If you already use SillyTavern's Vector Storage with Ollama, you likely have `nomic-embed-text` installed and nothing extra is needed - just make sure **Use semantic embeddings** is enabled in the **Configuration** section. If not, see [Memory Deduplication](#memory-deduplication) for setup instructions.

### 3. Leave the memory context budget alone (for now)

The default **Memory context budget** in simple mode is 3750 tokens - the combined total of all memory tiers at their default sizes. This number was chosen to work well with the recommended local models. If you reduce it, one or more tiers will start getting trimmed or cut off entirely to fit the lower limit, which may noticeably affect quality. Leave it at the default until you have a feel for how Smart Memory works in your setup, then adjust carefully in small steps if needed.

### 4. Chat

That's it. Smart Memory starts building memories from your next chat. Every few messages it reads what was said and files what is worth keeping. A status line in the panel says what it is doing, and the lists in the panel fill up as it goes.

Have chats from before you installed it? Open one and press **Memorize Chat** to read it in.

If the memory work feels slow, see [Thinking and speed](#thinking-and-speed) and the model list under [Recommended Setup](#recommended-setup). On a home graphics card the choice of memory model matters more than any setting.

## What It Does

Smart Memory keeps several kinds of memory, each for a different part of your story. All of them are filled in automatically while you chat, and all of them can be looked at and corrected in the extension panel.

| Memory                 | What it keeps                                               | How long it lasts                    |
| ---------------------- | ----------------------------------------------------------- | ------------------------------------ |
| Long-term memory       | Facts, the relationship, your preferences, important events | Every chat with the character        |
| Session memory         | The details of the current chat                             | This chat                            |
| Short-term summary     | A running summary of the older messages                     | This chat                            |
| Scene history          | A short summary of each finished scene                      | This chat                            |
| Story arcs             | Open threads: promises, goals, mysteries                    | This chat, or every chat when pinned |
| Canon                  | A written history of the character, a "story bible"         | Every chat with the character        |
| Profiles               | A snapshot of how the character and the world stand now     | This chat                            |
| Relationship history   | How each pair of characters feels about each other          | Every chat with the character        |
| Perspectives & Secrets | Who knows what, who suspects what, who is hiding what       | Every chat with the character        |
| State Ledger           | Where everyone is and what they wear and carry, right now   | This chat                            |

A few words that come up on this page:

- **Context** is the text the AI reads each time it replies. It is limited, and it is measured in **tokens** (a token is roughly three quarters of a word).
- The **memory LLM** is the model that does the memory work. It can be the model you roleplay with, or a separate one.
- **Extraction** is Smart Memory reading recent messages and picking out what is worth remembering. It happens in the background every few messages. One round of it is called a **memory pass**.
- **Injection** goes the other way: putting stored memories into the context so the AI can use them.
- A **tier** is one of the kinds of memory in the table above.

### Token Usage Display

A small bar in the settings panel shows how many tokens each memory tier is currently using in the AI's context. It updates after every response so you can see at a glance whether Smart Memory is taking up a sensible amount of your context.

When a tier is actively trimming content to fit its budget, its segment on the bar shows a red strip along the bottom edge. Hovering over the segment shows how many tokens were dropped. This is your signal to consider raising that tier's injection budget in the settings - or lowering another tier's budget to free up room.

**Auto-tune budgets** (off by default) does this balancing for you. It watches how much room each kind of memory really needs, and moves room from the ones that have some to spare to the ones that are being cut short. In simple mode your total stays exactly where you set it. The details are under [Simple and Advanced Mode](#simple-and-advanced-mode).

### Long-term Memory - Persistent Facts

Facts, relationship history, preferences, and significant events are extracted from your chats and saved for each character. These memories survive across all sessions - when you open a new chat with a character, everything they have learned is already there waiting.

Over time, memories are automatically consolidated so the same information does not pile up in slightly different forms. Smart Memory is good at recognising when two differently-worded entries are saying the same thing, so you end up with a clean, rich picture of the character rather than a growing cluttered list.

When a new memory describes a change - "Alex no longer distrusts Finn", "she moved to the capital", "the guild was disbanded" - the old fact is automatically retired and replaced rather than left alongside the newer truth as a contradiction.

Smart Memory also notes what each memory is about, as a handful of keywords. When one of those words comes up in the current exchange, that memory moves to the front of the queue and is placed where the AI reads it last, right before it replies. Mention the harbour, and what the character knows about the harbour is at hand. There is nothing to set up for this.

### Session Memory - Within-Chat Details

Granular details from the current session: scene descriptions, things that were revealed, how the relationship shifted, specific objects or places that came up. More detailed than long-term memory, and scoped to this chat only - it does not carry forward to future sessions, but it keeps the AI sharp on the specifics of what is happening right now.

Session memory is aware of what is already in long-term memory, so the two complement each other rather than duplicating information.

### Short-term Memory - Context Summary

When your conversation grows long enough that older messages start falling out of the AI's awareness, Smart Memory automatically writes a summary of everything so far and keeps it in context. The AI stays oriented in long stories even as older messages scroll away.

After the first summary is written, only new messages get folded in - the summary grows with your story rather than being rewritten from scratch every time. It also knows what is already captured in your long-term and session memories, so it focuses on narrative flow rather than repeating facts stored elsewhere.

The rolling summary sits alongside canon if you have it enabled - both can be active at the same time, covering different spans of your story's history.

### Scene Detection and History

Smart Memory watches for scene transitions - time skips, location changes, those little `---` dividers between scenes, and intimate partner changes. When one is detected, a short summary of the completed scene is saved. The last few scene summaries are kept in context so the AI always knows where the story has been, not just where it is. A summary that came out wrong can be corrected or removed in the Scene History panel: each scene has an edit and a delete button, and the change is in the prompt of your next message.

### Story Arcs - Open Threads

Unresolved narrative threads - promises made, character goals, mysteries introduced, tensions left hanging - are tracked and kept in context. When the story resolves one, it gets marked closed and a short narrative summary is generated for the record. This keeps the AI oriented toward where the story is going, not just reacting to the last message.

Story arcs normally start fresh with each new chat. If you are running a continuing story across multiple chats (new chats as chapters rather than fresh starts), you can **pin an arc** with the thumbtack button next to it. Pinned arcs are stored at the character level and appear automatically in every new chat with that character. Unpinning returns it to chat-local scope.

Group chats support pinned arcs too. Pinned arcs in a group are stored against the group itself rather than any individual character, and appear automatically whenever that group starts a new chat.

When a pinned arc gets resolved, it moves to a separate **Resolved Threads** section below the active list rather than being deleted. Resolved arcs are not injected into context but stay visible as a record of where the story has been. A **re-open** button reactivates the thread if the story revisits it; a **remove** button discards it entirely. The resolved state carries into future chats so closed threads arrive already marked as resolved. The Resolved Threads section is collapsed by default and hidden when empty.

### Canon

Once you have at least one resolved arc summary, you can generate a **canon document** - a stable prose narrative synthesized from those arc summaries and high-importance long-term facts. Think of it as a "story bible" for the character: not a list of bullet points, but a composed history written by the model from everything it has learned.

Canon gets its own dedicated slot, separate from the rolling short-term summary. Both can be active at the same time: the summary covers recent events, canon covers the broader history. Canon is stored at the character level and carries forward to new chats with the same character. It is cleared by **Fresh Start** and by the **Clear** button in the Long-term Memory section.

### Character and World Profiles

After each memory pass, Smart Memory writes short snapshots of how things stand and adds them to the context:

- **Character state** - current emotional state, active goals, relationship posture
- **World state** - active threads in the setting, recent developments, current scene context
- **Relationship matrix** - one line per named character, place or thing: how the character stands toward it, and how sure that is

Profiles are written from the stored memories, not from the chat. A memory pass that stored nothing new leaves them as they are and costs no model call. When you come back to a chat after the character has learned new things in another one, its profiles are brought up to date as the chat opens. A **Regenerate** button in the panel rewrites them whenever you want.

In group chats, each character has their own independent profile. Switching the character selector updates the profiles panel to show that character's snapshot, and each character's profile is added to context when they are about to respond.

### Relationship History

Besides individual memories, Smart Memory keeps track of how each pair of characters feels about each other. It does this with a few descriptive words, each with a strength: `trusting(high), cautious(medium)`. After each memory pass it looks at what changed in the scene. New words are added and existing ones are adjusted, so the picture builds up across chats instead of being rewritten each time. A pair keeps at most six words; the weakest one makes way when a seventh arrives.

The **Relationship History** section in the settings panel shows all tracked pairs for the current character. You can add pairs manually (useful for seeding a relationship described in the character card), edit any pair to correct or refine the descriptors, and delete pairs that are no longer relevant. Relationship History is cleared alongside long-term memories when you use **Clear Memories** or **Fresh Start**.

Only pairs whose names come up in the recent messages are put into the context, so this stays small even for a character who knows many people.

### Perspectives & Secrets

At the end of each scene, Smart Memory notes what each named character knows, suspects, wrongly believes, has no idea about, and is hiding from someone. The character who is about to speak gets their own notes privately. That lets the AI play them true to what they know: what to reveal, what to dodge, and what they honestly do not know.

There are five kinds of entries:

- **Knows** - facts the character is confident about
- **Suspects** - things they believe but have not confirmed
- **Believes (false)** - things they are sure of that are actually wrong (dramatic irony)
- **Unaware** - things they do not know and have not guessed
- **Hiding** - things they know but are actively concealing from a specific other character

The **Perspectives & Secrets** section in the panel lists the entries for the current character. You can add entries by hand, edit them and delete them. With a local model (hardware profile A) the feature is off by default, because it takes a capable model to get right. A checkbox in the section turns it on anyway.

**Believes** and **Hiding** entries are kept behind a spoiler block at the bottom of the list. It is collapsed by default and requires confirming a warning before it opens, so you do not accidentally reveal secrets that would spoil a mystery scenario. The block is always visible even when empty so you can tell at a glance whether any spoiler-type entries were extracted.

<details>
<summary>More detail: requests for more room, and secondhand memories</summary>

When the list of entries outgrows its share of the context, Smart Memory asks whether to give it more room for this roleplay. During normal play each yes adds 100 tokens. After **Memorize Chat** one question sets the size that is needed, plus 100 tokens to spare. The extra room applies to the current chat only and does not move the slider in the settings.

Long-term memories benefit too. A memory from a scene the speaking character was not present for is marked `[secondhand]` when it is put into the context, so the AI knows the character only heard about it. This can be switched off, which leaves such memories out altogether.

</details>

### Entity Registry

As memories are stored, Smart Memory keeps a list of who and what they are about: characters, places, objects, factions and concepts. The memory model works out what kind of thing each name is from the story itself, so invented names and made-up worlds are handled just as well as real ones. The list covers both long-term and session memories and is updated after each memory pass.

A collapsible **Entity Registry** panel in the settings shows all tracked entities with:

- Type badge (character / place / object / faction / concept) - click to edit if the classification is wrong
- Number of memories referencing the entity
- Last seen message index
- A **timeline button** that expands a vertical timeline of all memories involving that entity, ordered chronologically, with retired entries shown in muted style
- A **merge button** to combine two entities into one - useful when the model has created separate entries for the same person under different names, or when you want to collapse entries from different tiers together
- A **trash button** to remove an entity entirely, which also cleans up all references to it from stored memories

A **View Graph** button opens a full-screen map of everything the character remembers. People, places and things are the larger dots, coloured by type, with lines to the memories that mention them. Where one memory has replaced another, an arrow connects the two, so you can see what was retired and what took its place. You can drag the map, zoom, click a dot to highlight what it is connected to, and hover to read a memory in full. On a touch screen, drag with one finger, pinch with two to zoom, and tap a dot to select it. Session memories and retired memories can be switched on and off without closing the graph. It follows your SillyTavern theme.

### State Ledger

The State Ledger keeps track of how things are right now. Long-term memory holds lasting facts ("Kael was once a soldier") and session memory holds the details of the chat. The State Ledger answers the questions of the moment: where is Kael standing, what is he wearing, what is he carrying, what does the room look like.

Each kind of entity has its own card:

- **Character** - location, injuries, outfit/disguise, mood, active goal, carried items
- **Object** - owner, location, condition, status
- **Place** - occupants, hazards, political control, damage, accessibility
- **Faction** - leadership, objective, alliances, hostility level

The cards are kept up to date by the regular memory pass. They belong to the chat and do not carry over into a new one. You can also fill in or correct a card by hand: click the edit button below any entry in the Entity Registry.

<details>
<summary>More detail: merging, deleting and retyping entities that have a card</summary>

When you merge two entities that both have a state card, you are asked which card to keep. If only one has a card, it stays with the merged entity. Deleting an entity that has a card shows a warning first. Changing an entity's type moves its card to the new type; a type that cannot have a card (concept, unknown) drops it.

</details>

With a local model (hardware profile A) the State Ledger is off by default, because weaker models tend to fill in what they do not know with made-up placeholders. A checkbox in the section turns it on when your local model is up to it.

**If the AI starts repeating memory text word for word:** Perspectives & Secrets and the State Ledger are placed close to the latest message, where stronger models pay the most attention. Some models then quote them in their replies. If yours does, switch these two to **In-Prompt** placement in the advanced settings. That moves them out of the conversation and stops the quoting.

### Away Recap

Come back after a long break and not quite remember where you left off? Smart Memory generates a short "Previously on..." recap and shows it as a dismissible popup before the AI responds. It disappears after the first response - just a gentle reminder, not a permanent fixture.

### Continuity Checker

A manual tool for when something feels off. Click **Check Last Response** (or use `/sm-check`) and Smart Memory asks the AI whether the last response contradicts anything in your established facts. Useful for catching drift in long stories - the AI suddenly forgetting a character detail, reversing a decision that was already made, that kind of thing.

Enable **Auto-repair contradictions** to go one step further: when contradictions are found, Smart Memory generates a brief corrective note and slips it into the next AI response. The note is cleared automatically after that response - it is a one-shot nudge, not a permanent change. This costs one extra model call per check, so it is disabled by default.

When a repair is queued, a toast notification appears so you know it fired. Opening the Continuity section of the settings panel shows the full list of contradictions found and the exact correction text that will be injected. A **Cancel correction** button lets you discard the queued note before it fires if you disagree with it. If you do nothing, the correction goes through automatically on the next response.

On **Profile B** (hosted models), the continuity check runs automatically after every AI response - no button click required. A small badge appears in the settings panel header: **clean** (fades after a few seconds) or **N conflicts** (stays visible until the next check). The **Auto-check after each response** checkbox lets you turn this off while staying on Profile B if you would rather check manually. On Profile A (local hardware) the check is manual-only.

> **Note:** The continuity checker is only as good as the model doing the checking. It checks against your stored memories, the AI character card, and your active user persona - but it is still a sanity check, not a guarantee.

---

## Recommended Setup

Smart Memory is designed to work _alongside_ SillyTavern's built-in vector storage, not replace it. Think of them as complementary layers - vector storage retrieves specific details on demand when they seem relevant, while Smart Memory keeps a curated set of important facts and narrative context always present.

| Layer                         | What it does                                                     |
| ----------------------------- | ---------------------------------------------------------------- |
| **Smart Memory - long-term**  | Always-present character facts from all previous sessions        |
| **Smart Memory - short-term** | Always-present narrative summary of everything before the window |
| **Smart Memory - session**    | Always-present curated details from the current chat             |
| **Vector storage**            | Retrieves specific details on demand when they are relevant      |
| **Message Limit** extension   | Hard cap on raw messages in context - your VRAM budget           |

If you are on limited VRAM (8GB or less), keep the Message Limit extension enabled and consider lowering **Max session memories** to around 15 to keep prompt size comfortable.

### Recommended local models

These models have been tested against Smart Memory's extraction prompts and are listed in order of recommendation - each step down trades quality or precision for a smaller footprint or faster extraction. Reference hardware for testing is an RTX 2080 (8 GB VRAM). Models requiring more VRAM than that are noted as community reports.

[**`gemma4`**](https://ollama.com/library/gemma4) - primary recommendation. Passes all extraction tests cleanly. Produces sharp, precise character facts, well-formed arc descriptions, and accurate session details. Does not over-extract - what it finds is genuinely there. Reference hardware uses `e4b-it-q4_K_M` - this is the minimum tested variant and the floor of what is recommended. Larger variants will perform at least as well. Smaller variants have not been tested and are not recommended. Gemma 4 is a reasoning model. On the Ollama source Smart Memory asks it to answer without thinking, which is what makes it fast enough for memory work and costs nothing in quality on our tests. On other sources it thinks before every answer and takes much longer per message than Qwen, unless the server can be asked not to (see [Thinking and speed](#thinking-and-speed)). See [Reasoning models](#reasoning-models) below.

[**`Huihui-Qwen3-VL-8B-Instruct-abliterated`**](https://huggingface.co/huihui-ai/Huihui-Qwen3-VL-8B-Instruct-abliterated) (6.1 GB) - good balance of quality and speed. Produces accurate character facts and reliably identifies open narrative threads without the reasoning overhead of Gemma 4. Can over-extract on arcs and session memory - tends to file more items than strictly necessary.

[**`mistral:7b`**](https://ollama.com/library/mistral) (4.1 GB) - quality fallback for 6 GB cards or tighter budgets on 8 GB. Extraction quality is lower across all tiers - character details are sometimes less precise, session memory undercounts on shorter exchanges, and arc descriptions tend to be vaguer. Still functional and worth using if the 2 GB saving over Qwen matters to you.

[**`gemma3:4b`**](https://ollama.com/library/gemma3) (3.3 GB) - minimum viable option. The quality gap is meaningful: on shorter exchanges it can misread character traits, occasionally produces duplicate entries in a single pass, and is more prone to extracting from prompt examples rather than conversation content on complex prompts. Use it only if 4 GB is a hard limit and you accept that memory quality will be noticeably lower than the models above.

Smart Memory's prompts are longer than typical chat prompts - a model that works fine for roleplay may still struggle with extraction if the combined prompt length exceeds its effective context window. If you get empty or garbled extraction output with a different model, context overflow is the most likely cause. Use the **Test Extraction Model** button to check any model before committing to it.

### Reasoning models

A reasoning model "thinks" before it answers: it writes out its reasoning first and the actual answer after. Smart Memory supports these models and removes the thinking before it reads the answer.

Most reasoning models are poor at memory work. DeepSeek R1 and similar models think at great length, run out of room before they answer, and then produce garbled results. Gemma 4 is the exception: it handles the memory tasks cleanly and performs well above what its size suggests. Do not assume another reasoning model behaves the same. Run the [model test](#testing-your-model) before you settle on one.

Thinking is also slow. The next section says what Smart Memory does about that.

If pieces of the model's thinking turn up in your profiles or relationship history, SillyTavern does not know how your model marks its thinking. See [Reasoning Templates](#reasoning-templates) in the Advanced section.

### Thinking and speed

A reasoning model thinks before every answer, however small the question. On local hardware that thinking is most of the time a memory call takes: a yes/no scene check can spend several seconds thinking to produce one word, and an extraction call can spend a minute or more before it writes its first line.

So when the Memory LLM source is **Ollama**, Smart Memory asks the model to answer without thinking. This is the default and you do not have to do anything.

> **Leave Thinking off unless you have a reason.** On the reference hardware, turning it on made the same memory work take 4 to 14 times as long with Gemma 4, and the results were no better. With all features on, that is the difference between a short pause and a wait of ten minutes or more between messages.

The **Thinking** setting under Memory LLM has three options:

| Option                     | What it does                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Off (default, fastest)     | Every memory call answers directly                                                                                                           |
| For extraction only (slow) | Extraction, summaries and profiles think. Yes/no and keyword calls (AI scene detection, supersession checks, trigger keywords) stay direct   |
| Always (slowest)           | Thinking is left to the model on every call                                                                                                  |

The one reason to turn it on: a reasoning model that produces poor or empty memories without its thinking. Gemma 4 is not one of them, it passes the full extraction test suite with thinking off. To find out about your own model, run **Test Extraction Model** with Thinking off first. Only if tiers fail, try "For extraction only" and run the test again.

The setting does nothing for models that do not think, and it only applies to the Ollama source.

**OpenAI Compatible source (experimental).** Servers that speak the OpenAI format have no common switch for thinking, so here it is a checkbox you turn on yourself: **Ask the server not to think**, below the Model field. With it on, every memory request also carries the request fields that llama.cpp, vLLM, KoboldCpp, Ollama's `/v1` address and OpenRouter use for this. Whether it works depends on your server and your model:

- If the server understands one of the fields, the model answers directly. Measured on Ollama's `/v1` address with a small Gemma 4: about 8 seconds per call with thinking, under 1 second without.
- If the server rejects the request because of the fields, Smart Memory sends it again with fewer of them and then without, and tells you once when none were accepted. Memory work goes on either way.
- If the server ignores the fields, nothing changes and the model keeps thinking.

To see which of these you have, tick the box and run **Test Extraction Model**. On a local server the test shows the model's thinking live while it runs: no thinking preview means it worked. If memory calls start failing after you ticked the box, untick it.

On the **Main API** and **ST Connection Profile** sources Smart Memory cannot switch thinking off. There it is controlled by the backend itself or by SillyTavern's own reasoning settings, and a reasoning model will think on every memory call unless you turn it off there.

### Testing your model

The **Test Extraction Model** button (in the **Configuration** section, below the hardware profile) runs the extraction pipeline against three fixed roleplay scenarios and shows you the model's raw output for each tier. All five tiers always run regardless of which are enabled in your settings - you can evaluate the full pipeline before committing to a configuration.

The test is safe to run mid-roleplay - it uses its own private scenarios and never writes anything to your session, chat history, or stored memories.

**What the test does:**

- Runs long-term memories, session memories, and story arcs through a 30-message fantasy investigation scenario
- Runs Perspectives & Secrets through a separate village healer scenario that calls for all five kinds of entries
- Runs State Ledger through a separate dungeon heist scenario with a small set of known entities
- Displays results one tier at a time with **Previous** and **Next** buttons to step through them
- Each tier shows the model's raw output in a text area alongside a hint describing what a capable model should produce
- If any tier returns empty output the test stops immediately and reports which tier failed

**What to look for:** structured lines that start with a tag (`[fact]`, `[scene]`, `[arc]` and so on) and say something real about the scenario. Vague items, or the same fact repeated in other words, are signs of a weaker model. Completely empty output means the model is not suitable. The hint shown with each tier says what a capable model should produce.

<details>
<summary>What a good result looks like, tier by tier</summary>

**Long-term memories, session memories, story arcs** (investigation scenario - multiple named characters, key revelations, explicit promises, and open threads):

- **Long-term memories**: 5 or more items covering character facts, relationships, and significant events
- **Session memories**: 4 or more items covering scene details, revelations, and developments
- **Story arcs**: 3-4 items identifying unresolved threads - not events that already happened

**Perspectives & Secrets** (village healer scenario - four characters, secondhand knowledge, a hidden secret):

- Should produce entries across most or all five tag types: `[knows]`, `[suspects]`, `[believes]`, `[unaware]`, `[hiding]`
- A model that confuses `[knows]` with `[hiding]`, or misses all entries of a tag type entirely, may not be suitable for this tier

**State Ledger** (dungeon heist scenario - small cast with observable physical state):

- Should extract current physical state for the named entities that have observable state
- Characters mentioned but with no observable state should produce no entry
- Any field value of "unknown", "none", or a placeholder means the model is padding rather than omitting unknowns - unsuitable for state extraction

</details>

---

## Manual Operations

Smart Memory runs by itself, but everything it does can also be started, corrected or undone by hand. The buttons described here are in the extension panel.

Already have chats from before you installed Smart Memory? **Memorize Chat** reads an existing chat and builds the full set of memories, scene history, arcs and summary from it.

### Memorize Chat

Reads the full chat history and builds memories from it - long-term facts, session details, scene history, story arcs, summary, and profiles. Use this to bring Smart Memory up to speed on an existing chat, or to build up a character's long-term memories from older sessions.

In group chats, Memorize Chat processes all active group members - not just the one currently selected. Each character gets their own pass through the messages, their own memories, and their own profiles at the end.

A **Cancel** button appears during processing. Cancelling stops right away: with Ollama or an OpenAI-compatible memory model the call in progress is aborted, with the main API the run stops when the current call returns. Anything processed so far is saved, and the chunk that was interrupted is picked up again next time. Switching to another chat also stops the run.

If memories already exist for one or more characters, a confirmation prompt appears before processing begins. Running Memorize Chat repeatedly on the same chat can introduce near-duplicate entries. Use **Forget This Chat** first if you want a clean re-run.

Only accepted messages are processed - swiped alternatives are ignored.

To build long-term memories from multiple older chats, open each one and run Memorize Chat. Memories accumulate and deduplicate automatically. Skip any chats you would rather not include.

### Forget This Chat

Clears all chat-scoped context - summary, session memories, scene history, story arcs, profiles, and the session entity list. The following are not cleared and carry forward unchanged: long-term memories, relationship history, state cards, canon, pinned arcs, and the persistent entity registry. Useful before a Memorize Chat run to re-derive everything cleanly from scratch.

### Fresh Start

Clears everything for a clean slate - long-term memories, canon, and entity registry for the current character, plus all chat-scoped tiers (summary, session memories, scene history, arcs, profiles). The AI will begin building fresh memories from the next message onward. Asks for confirmation before proceeding - this cannot be undone.

To prevent a specific chat from contributing to long-term memory at all, use **Read-only mode** instead.

### Read-only Mode

The **Read-only mode - protect character memories** toggle sits just below the chat action buttons. When it is on, the character arrives with all their memories and behaves completely normally - but nothing from this chat gets written back to their permanent history. No new long-term memories, no new arcs, no canon or profile updates.

Use it to safely explore a risky scene before deciding whether to commit it to the character's history. Or for a completely consequence-free session where nothing changes permanently. When you turn it off, their memories are exactly as you left them before the session.

While read-only is on, SillyTavern's delete-message buttons are hidden. Deleting messages would shift which part of the chat the session covers, so turn read-only off first if you need to delete something. Memorize Chat, the Extract Now buttons and the profile Regenerate button are not available either, since they do the opposite of what read-only is for.

When you turn read-only off, a dialog asks what to do with the session:

- **Commit** - keeps everything. Smart Memory reads the session into memory now: session and long-term memories, arcs, the state ledger and profiles are built as if read-only had never been active. A long session is read in several steps, so this can take a while. The messages stay visible.
- **Discard** - throws everything away. Session memories are purged and the messages from the read-only window are hidden from the AI so they can never influence future extraction passes.

Closing the dialog without choosing (Escape, or a click outside it) leaves read-only on. Read-only cannot be switched off while a memory pass is running; wait for the status line to settle and try again.

You can toggle read-only on and off multiple times in the same chat; each window is handled independently.

**Using read-only with checkpoints and branches:** SillyTavern's checkpoint and branch features save the chat up to a specific point as a new file. Smart Memory's long-term memories are shared across all chats with the same character - they do not roll back if you switch to an older checkpoint or branch. If you plan to explore alternative story paths this way, enable read-only mode first. Smart Memory will warn you with a notification if you create a checkpoint or branch without it active.

### Separate Memories in Every Chat

Normally a character has one set of memories, and every chat with that character shares it. That is what you want for a companion who should remember you from one chat to the next. It is not what you want for a narrator or game master card that you use for many unrelated stories: there, one story's facts end up in the next.

Tick **Separate memories in every chat** (below Read-only mode) to change this for the character the panel is showing. In a group chat that is the character selected at the top of the panel.

- The character then keeps a separate set in every chat: long-term memories, relationship history, Perspectives & Secrets, canon and entities.
- A chat starts with the memories the character learned in that chat. A new chat starts empty.
- Relationship history, Perspectives & Secrets and canon cannot be sorted by chat afterwards, so they start empty and fill up again as the story goes on. **Memorize Chat** rebuilds all of it from the chat's messages if you do not want to wait.
- Pinned story arcs are no longer carried into the character's other chats.
- The shared memories are not deleted. Untick the box and they are back. What the character learned while the box was ticked stays with those chats.
- **Fresh Start** and **Clear** then only empty the memories of the open chat.

The setting is per character. Other characters keep sharing their memories between chats.

### Per-tier Extract Buttons

Each memory tier has its own **Extract Now** or **Extract** button that processes a recent window of messages - not the full chat. Useful for pulling in the latest exchanges outside the automatic schedule.

| Button                | Window                                    |
| --------------------- | ----------------------------------------- |
| Long-term Extract Now | Last 20 messages                          |
| Session Extract Now   | Last 40 messages                          |
| Extract Arcs Now      | Last 100 messages                         |
| Extract Scene         | The scene in progress or last 40 messages |

Every window is also limited to about 6000 tokens of chat text. When the messages in a window are longer than that, the most recent ones are used. This keeps an extraction prompt inside the model's context window however long the individual messages are.

For the full chat backlog, use **Memorize Chat** instead.

### Other Per-tier Buttons

- **Summarize Now** - forces a short-term summary right now, ignoring the threshold
- **Generate Canon** - synthesizes a prose narrative from resolved arc summaries and high-importance facts. Requires at least one resolved arc summary. On Profile B this runs automatically after each arc closes. Canon is stored at the character level and survives across chats - cleared by Fresh Start and the Long-term Memory Clear button. The canon textarea is also editable directly
- **Generate Recap Now** - generates and shows a recap popup on demand
- **Check Last Response** - runs the continuity check against the last AI response
- **Regenerate Profiles Now** - regenerates character and world profiles immediately
- **Clear** buttons on each tier - remove all stored data for that tier

### Editing and Adding Memories Manually

Every entry in the long-term memory, session memory, and story arc lists has action buttons:

- **Pencil (edit)** - replaces the entry with an inline text editor. Edit the content and click **Save**, or **Cancel** to discard changes. Not shown on retired memories.
- **Trash** - removes the entry immediately without generating a summary. For story arcs this permanently discards the thread.
- **Checkmark (story arcs only)** - resolves the arc: generates an arc summary, moves it to the Resolved Threads panel, and on Profile B triggers automatic canon regeneration. Use this when a thread has genuinely concluded in the story. The summary is built from recent scene context, so it works best when clicked shortly after the thread resolves in the roleplay - resolving old threads retroactively may produce vague summaries. Use the trash button instead if you just want to remove an arc without summarising it.
- **Pin (active story arcs only)** - marks the arc as persistent so it carries into future chats. The pin icon turns gold and the arc gets a gold left border when pinned. Click again to unpin. In group chats, the pin stores the arc against the group rather than an individual character.
- **Re-open (resolved arcs only)** - moves the arc back to the active list. If an equivalent thread is already active the resolved copy is discarded instead.
- **Remove (resolved arcs only)** - discards the resolved arc from the panel and the persistent store.
- **Jump to source** - scrolls the chat to the message window the memory was extracted from. Shown on session memories whenever provenance is available, and on long-term memories when the memory was extracted from the current chat.

Below each list an **Add** form lets you insert a new entry manually:

- For long-term and session memories, a color-coded type picker lets you choose the type before adding. Each type is shown in its badge color so you can see what you are picking.
- For story arcs, just type the thread and click **Add**.

Manual edits take effect immediately and are added to the prompt on the next message.

---

## Known Limitations

**Editing past messages** - If a message is edited after Smart Memory has already extracted memories from it, those memories are not updated. The character may hold beliefs formed from the original text that no longer match the edited version. If you edit a message and the change is significant, review the relevant memory entries manually and correct or delete them as needed.

**Hiding past messages** - Hiding a message that Smart Memory has already processed does not remove the memories formed from it. The information stays in the character's memory even though the message is no longer in context.

**Checkpoints and branches** - See the [Read-only Mode](#read-only-mode) section.

---

## Reference

Everything from here down is for looking things up. You do not need any of it to use Smart Memory: the defaults are chosen to work.

## Settings

All settings are saved automatically. Hardware Profile, Memory LLM, and Memory Deduplication are in the **Configuration** accordion at the bottom of the extension panel.

### Simple and Advanced Mode

The settings panel has two modes so you can keep things simple or go deep:

- **Simple mode** (default) - shows only the most commonly adjusted settings: hardware profile, extraction frequency (Low/Medium/High), and how much context Smart Memory is allowed to use. Everything else runs on sensible defaults.
- **Advanced mode** - reveals the full set of controls: per-tier context budgets, where each tier appears in the prompt, how deep, what role, the template text, summarization thresholds, response length budgets, and the Consolidation section. Toggle it with the **Advanced mode** checkbox at the top of the settings panel.

Switching from simple to advanced never overwrites your values - the advanced controls always show the current state.

| Setting           | Default | Description                                                                                                                                                                                                                                                             |
| ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auto-tune budgets | Off     | Automatically adjusts per-tier injection budgets based on observed demand. Each tier is sized to its actual usage plus 15% headroom. In simple mode the total stays fixed and budget moves from tiers with room to spare to tiers that are trimming; in advanced mode tiers only grow and never drop below their defaults. In group chats, budgets are sized for the most memory-heavy character seen this session |

When all kinds of memory together need more than the total, each is cut by the same proportion. Turning auto-tune on takes effect at once, using what has been measured so far.

### Hardware Profile

Smart Memory adjusts its behavior based on whether you are using a local model or a hosted service. The profile is auto-detected from your Memory LLM selection but can be overridden manually.

| Setting          | Default | Description                                                                                                                                                                                                                                                                                           |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hardware profile | Auto    | Auto-detects from your memory source. Ollama or WebLLM selects Profile A (fewer model calls, lighter extraction). Main API, OpenAI Compatible, or ST Connection Profile selects Profile B (richer extraction, automatic continuity checks, auto-canon). Override manually if auto-detection does not match your setup |

**Profile A** (local hardware - Ollama, WebLLM) is designed to be conservative with model calls. Extraction runs on a schedule, scene AI detection is off by default, the continuity check is manual-only, and canon generation is triggered manually. This keeps things running smoothly on limited VRAM.

**Profile B** (hosted models - Main API, OpenAI Compatible) takes advantage of faster, less constrained inference. The continuity check runs automatically after every response, canon regenerates automatically when an arc closes, and profile regeneration can be scheduled on a message-count interval in addition to extraction passes.

### Memory LLM

Selects which AI model handles all Smart Memory work - summarization, extraction, and recap generation. Setting this to a lighter model leaves your main roleplay model free for the actual story.

Options: **Main API**, **Ollama**, **OpenAI Compatible**, **WebLLM Extension**, or **ST Connection Profile**.

**ST Connection Profile** lets you pick any saved SillyTavern connection profile to use for memory work. The profile's server URL, model, and API credentials are used automatically - no re-entry needed. This is the easiest option if you already have your extraction model saved as an ST profile. Select the source, then choose a profile from the dropdown that appears. Only Chat Completion and Text Completion profile types are supported.

> **URL format:** Enter only the base URL - do not include `/v1` at the end. The extension appends the full path automatically. For example, NovelAI should be entered as `https://text.novelai.net/oa`, not `https://text.novelai.net/oa/v1`.
>
> **Cloud providers and CORS:** Remote/cloud APIs (such as Nvidia NIM, OpenRouter, or OpenAI) are automatically routed through SillyTavern's server-side proxy, which avoids the CORS restrictions those services impose on browser connections. Local servers (localhost and private network addresses) are contacted directly as before - no proxy or extra setup needed for either case.
>
> **Free tier rate limits:** Free tier accounts on cloud providers typically allow only a few requests per minute. Smart Memory makes several sequential requests during catch-up and other multi-pass operations, which can exceed these limits and cause errors partway through. A paid tier or a provider with generous rate limits is recommended for regular use.
>
> **Privacy:** Chat history is included in extraction prompts and sent to the configured API. Users with sensitive or adult content should use a local model (Ollama) to keep all data on their own machine.

**Thinking** (Ollama source): whether a reasoning model may think during memory work - **Off** (default), **For extraction only**, or **Always**. Thinking is the main reason memory work gets slow, so leave it off unless the model test shows your model needs it. See [Thinking and speed](#thinking-and-speed).

**Ask the server not to think (experimental)** (OpenAI Compatible source): off by default. Turn it on if you run a reasoning model on llama.cpp, KoboldCpp, vLLM, OpenRouter or a similar server and memory work is slow. It depends on the server whether it has any effect. See [Thinking and speed](#thinking-and-speed).

**Advanced:** A **Generation budget** slider is available in advanced mode. It sets the maximum tokens the Memory LLM may generate per extraction call. The default of 8192 is generous enough for any thinking model under normal conditions. Raise it only if extractions are consistently aborting before producing output on a very verbose thinking model. An **Unlimited (-1)** checkbox is also available - use it with caution on local hardware, as a runaway generation will lock up Ollama until it is manually stopped.

### Memory Deduplication

Smart Memory uses a small helper model to understand whether two memories are saying the same thing, even if the wording is completely different. For example, "Finn is Senjin's anchor" and "Finn serves as Senjin's emotional foundation" look nothing alike as text, but the helper model recognises them as the same fact and prevents the duplicate from being stored. The same helper model is also used to measure how relevant each stored memory is to the current moment in the story, which affects which memories get prioritised in context.

This helper model is tiny and runs on CPU - it does not compete with your main roleplay model for VRAM or slow anything down.

If you do not have an embedding model set up, Smart Memory falls back to keyword matching automatically. It works, but catches fewer paraphrased duplicates.

| Setting                 | Default                         | Description                                                                                                               |
| ----------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Use semantic embeddings | On                              | Use the helper model to compare memories by meaning rather than by shared words                                           |
| Embedding source        | Ollama                          | Which server provides embeddings: Ollama or any OpenAI-compatible endpoint                                                |
| Embedding URL           | _(blank, uses localhost:11434)_ | Base URL of your embedding server - only change if it is on a different port or host                                      |
| Embedding model         | `nomic-embed-text`              | The model used for meaning comparison                                                                                     |
| Keep model in memory    | Off                             | (Ollama only) Keeps the helper model loaded between calls - faster if Smart Memory runs frequently                        |

**Ollama:** The embedding model must be installed before enabling this. If you already use SillyTavern's built-in Vector Storage extension with Ollama, you likely have `nomic-embed-text` installed already. If not:

```sh
ollama pull nomic-embed-text
```

**OpenAI Compatible:** Set the embedding source to "OpenAI Compatible", paste the address of your server, and type the model name it exposes for embeddings. Works with any server that implements an OpenAI-style embeddings endpoint. The address can be the base URL, with or without `/v1`, or the full address ending in `/embeddings`. If your server requires an API key, enter it in the API key field - it is stored in extension settings alongside other Smart Memory configuration. This key is separate from the Memory LLM key: enter it here as well when both go to the same provider.

**If it does not connect:** press **Test connection**. It names the address it asked and what came back: the server's own error text (a rejected key, an unknown model name), or that the server could not be reached at all. The request is sent by your browser, not by the SillyTavern server, so the address must be reachable from the device you are using, and the server must accept requests from a web page. Ollama only accepts pages it knows: when you open SillyTavern from another device, add that address to `OLLAMA_ORIGINS`.

While embeddings fail, a notice at the top of the panel says so and Smart Memory uses keyword matching until a request succeeds again.

### Long-term Memory

| Setting                    | Default                                               | Description                                                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enable long-term memory    | On                                                    | Extract and inject persistent character facts                                                                                                                                                      |
| Extract every N messages   | 3                                                     | How often automatic extraction runs                                                                                                                                                                |
| Max memories per character | 25                                                    | Hard cap on total stored memories. Storage is also balanced per type - no single type (fact, relationship, preference, event) can exceed `max / 4` entries so one category cannot crowd out others |
| Injection token budget     | 500                                                   | When memories would exceed this limit, the least important ones are trimmed first - based on importance, how permanent they are, how recently they were recalled, and confidence                   |
| Injection template         | `Memories from previous conversations:\n{{memories}}` | Wrapper text                                                                                                                                                                                       |
| Injection position         | After Main Prompt                                     | Where in the prompt memories appear                                                                                                                                                                |

The long-term list shows a **retired** badge on superseded entries. A "Show retired memories" toggle reveals them. Each retired entry has a "superseded by" link to the replacement. Memories with unresolved contradictions show a yellow warning indicator.

### Session Memory

| Setting                  | Default                                   | Description                                                                 |
| ------------------------ | ----------------------------------------- | --------------------------------------------------------------------------- |
| Enable session memory    | On                                        | Extract and inject within-session details                                   |
| Extract every N messages | 3                                         | How often automatic extraction runs                                         |
| Max session memories     | 30                                        | Consider lowering to ~15 on limited VRAM                                    |
| Injection token budget   | 400                                       | When memories would exceed this, the least important ones are trimmed first |
| Injection template       | `Details from this session:\n{{session}}` | Wrapper text                                                                |
| Injection position       | In-chat @ depth 3                         | Sits just above ST's default vector depth                                   |

### Short-term Memory

| Setting                   | Default                      | Description                                                                      |
| ------------------------- | ---------------------------- | -------------------------------------------------------------------------------- |
| Enable auto-summarization | On                           | Automatically summarize when the threshold is reached                            |
| Context threshold         | 80%                          | Start summarizing when the context reaches this percentage of the model's limit  |
| Summary response length   | 2000 tokens                  | How long the summary can be - also acts as the cap on what gets added to context |
| Injection template        | `Story so far:\n{{summary}}` | The wrapper text around the summary                                              |
| Injection position        | After Main Prompt            | Where in the prompt the summary appears                                          |

### Scene Detection

| Setting                | Default           | Description                                             |
| ---------------------- | ----------------- | ------------------------------------------------------- |
| Enable scene detection | On                | Watch for scene breaks and keep a running scene history |
| AI detection           | Off               | More accurate but costs an extra model call per message |
| Keep last N scenes     | 5                 | How many scene summaries to retain                      |
| Injection token budget | 300               | Oldest scenes dropped first when the limit is exceeded  |
| Injection position     | In-chat @ depth 6 | Further back in context                                 |

### Story Arcs

| Setting                | Default           | Description                                        |
| ---------------------- | ----------------- | -------------------------------------------------- |
| Enable arc tracking    | On                | Extract and keep open narrative threads in context |
| Max tracked arcs       | 10                | Oldest arcs are dropped when the limit is hit      |
| Injection token budget | 700               | Oldest arcs trimmed first when exceeded            |
| Injection position     | In-chat @ depth 2 | Near current action, alongside chat vectors        |

### Consolidation

Over time, the same information can accumulate in slightly different forms across multiple extraction passes. Consolidation runs quietly in the background after each extraction and asks the AI to merge near-identical or redundant entries into richer single items. You end up with fewer, better memories rather than a growing list of overlapping notes.

The Consolidation section is only visible in advanced mode. In simple mode it always runs on the defaults below.

| Setting                               | Default | Description                                                                                |
| ------------------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| Enable consolidation                  | On      | Master toggle - turning this off skips consolidation for both long-term and session memory |
| Long-term: consolidate [fact] after   | 4       | How many unprocessed entries of this type accumulate before a consolidation pass fires     |
| Long-term: consolidate [relationship] | 3       |                                                                                            |
| Long-term: consolidate [preference]   | 3       |                                                                                            |
| Long-term: consolidate [event]        | 4       |                                                                                            |
| Session: consolidate [scene] after    | 3       | Same logic, for session memory types                                                       |
| Session: consolidate [revelation]     | 3       |                                                                                            |
| Session: consolidate [development]    | 3       |                                                                                            |
| Session: consolidate [detail]         | 3       |                                                                                            |

### Canon

| Setting            | Default                         | Description                                                                        |
| ------------------ | ------------------------------- | ---------------------------------------------------------------------------------- |
| Enable canon       | On                              | Add canon to context and allow auto-regeneration. Turning this off suppresses both |
| Injection budget   | 800 tokens                      | Canon text is trimmed from the end if it would exceed this limit                   |
| Injection template | `Character history:\n{{canon}}` | The wrapper text around the canon document                                         |
| Injection position | After Main Prompt               | Where in the prompt canon appears                                                  |

The **Generate Canon** button synthesizes a prose narrative from resolved arc summaries and high-importance long-term facts, stores it at the character level, and immediately adds it to context. At least one resolved arc summary is required. On Profile B this regenerates automatically after each arc closes. Canon is stored at the character level and survives across chats - it is cleared by Fresh Start and the Long-term Memory Clear button. The canon textarea in the Canon section is also editable directly if you want to adjust it by hand.

### Character and World Profiles

| Setting                | Default           | Description                                                                                               |
| ---------------------- | ----------------- | --------------------------------------------------------------------------------------------------------- |
| Enable profiles        | On                | Generate and add state snapshots to context after each extraction pass                                    |
| Regenerate when older than | 30 minutes    | When you open a chat, profiles older than this are rewritten if the character's memories changed since    |
| Also regenerate every  | Off (0)           | Profile B only. Regenerate every N messages even if extraction has not run. 0 = on extraction passes only |
| Response length        | 600 tokens        | How long the profile generation response can be                                                           |
| Injection token budget | 400               | Trim profiles if they would exceed this many tokens                                                       |
| Injection position     | After Main Prompt | Where in the prompt profiles appear                                                                       |

A live token count shows how much context the current profiles are using. A **Regenerate Profiles Now** button forces immediate regeneration. The current profiles are shown read-only below the controls.

### Relationship History

| Setting                     | Default | Description                                                                         |
| --------------------------- | ------- | ----------------------------------------------------------------------------------- |
| Enable relationship history | On      | Extract and inject per-pair emotional state across sessions                         |
| Injection token budget      | 250     | Budget for the relationship block; funded from within the shared 3750 token default |
| Injection position          | In-chat | Where the relationship block appears in the prompt                                  |
| Injection depth             | 5       | Distance from the user prompt (lower = closer)                                      |

### Perspectives & Secrets

| Setting                               | Default        | Description                                                                                                                |
| ------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Enable Perspectives & Secrets         | On (Profile B) | Extract and inject per-character knowledge maps at scene breaks. Off by default on Profile A; enable with the override    |
| Enable on Profile A                   | Off            | Override to run epistemic extraction on Profile A hardware. Requires a reasoning-capable local model                      |
| Inject "does not know" entries        | On             | Include what each character is unaware of in their knowledge block (for dramatic irony)                                    |
| Frame secondhand long-term memories   | On             | Prefix long-term memories with `[secondhand]` when the responding character was not present for the scene they came from   |
| Injection token budget                | 200            | Budget for the knowledge block; funded from within the shared total                                                       |
| Injection position                    | In-chat        | Where the knowledge block appears in the prompt                                                                            |
| Injection depth                       | 1              | Distance from the user prompt (lower = closer); depth 1 places it right after the most recent context                     |

### State Ledger

| Setting                | Default | Description                                                                                                                                              |
| ---------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enable State Ledger    | Off     | Extract and inject current entity state cards. On Profile A hardware a confirmation is shown first - this feature works best with a reasoning-capable model |
| Injection token budget | 200     | Budget for the state block; funded from within the shared total                                                                                          |
| Injection position     | In-chat | Where the state block appears in the prompt                                                                                                              |
| Injection depth        | 1       | Distance from the user prompt (lower = closer)                                                                                                           |

### Away Recap

| Setting      | Default | Description                                          |
| ------------ | ------- | ---------------------------------------------------- |
| Enable recap | On      | Show a recap popup when returning after a long break |
| Threshold    | 4 hours | Minimum time away before a recap is generated        |

### Continuity Checker

| Setting                        | Default | Description                                                                                                                                                                                         |
| ------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auto-check after each response | On      | Profile B only. Run the continuity check automatically after every AI response. Turn this off to check manually while staying on Profile B                                                          |
| Auto-repair contradictions     | Off     | Profile B only. When contradictions are found, generate a short corrective note and slip it into the next response. Cleared automatically after that response. Costs one extra model call per check |

---

## Slash Commands

| Command              | Description                                                                                                                                                                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/sm-check`          | Check the last AI response for contradictions against established facts                                                                                                                                                                                                          |
| `/sm-summarize`      | Force a short-term summary generation now                                                                                                                                                                                                                                        |
| `/sm-extract`        | Run a full extraction pass over the recent chat now, without waiting for the interval: every enabled tier, and every member in a group chat                                                                                                                                      |
| `/sm-recap`          | Generate and show a "Previously on..." recap popup now                                                                                                                                                                                                                           |
| `/sm-search <query>` | Search all memories by meaning and show a results popup. Optional `k=N` sets the result count (default 10, max 50); `min=N` sets a minimum match quality to filter weak results (default 0.5, range 0-1). Falls back to keyword matching when the embedding model is unavailable |

---

## Memory Types

**Long-term** memories are tagged by type:

- `fact` - established truths about the character, world, or setting
- `relationship` - the current state and history of the relationship
- `preference` - what the user demonstrably enjoys (themes, tone, pacing)
- `event` - significant events that should be recalled in future sessions

**Session** memories are tagged by type:

- `scene` - current or recently completed scene details
- `revelation` - something discovered or revealed this session
- `development` - how the relationship or situation changed
- `detail` - specific facts, names, objects, or places mentioned

Extraction also assigns:

- **Importance (1-3)** - how impactful the memory is (`1` fluff, `2` context, `3` core)
- **Expiration** - expected durability:
  - `scene` (short-lived)
  - `session` (current chat scope)
  - `permanent` (durable, keep aggressively)

When the memory budget is full and something needs to be trimmed, Smart Memory keeps the entries that matter most and quietly drops the ones that have become less relevant over time. See [Memory Prioritisation](#memory-prioritisation) in the Advanced section for details on how this works.

### Supersession

When the story changes a fact - a character moves, a relationship ends, a decision is reversed - Smart Memory detects this and retires the old memory automatically rather than leaving two contradictory versions sitting side by side. The old memory is kept in storage (visible with the "Show retired memories" toggle) but is no longer added to the AI's context.

See [How Supersession Works](#how-supersession-works) in the Advanced section if you are curious about the detection mechanism.

### Contradiction Warnings

When two stored memories cannot both be true and neither clearly replaces the other, they are flagged with a yellow warning indicator. Use **Check Last Response** to surface and optionally repair these conflicts.

---

## Advanced

This section covers the technical details behind Smart Memory's behaviour. You do not need to read it to use the extension - everything works out of the box. It is here for curious users and for anyone tuning Smart Memory alongside other extensions.

### Reasoning Templates

Smart Memory removes a reasoning model's thinking from its answer before reading it. It uses SillyTavern's own reasoning templates for that, so any model SillyTavern already recognises works without setup. To check or change it:

1. In SillyTavern, open **User Settings** → **Advanced Formatting** → **Reasoning**
2. Select the template that matches your model, or set a custom prefix and suffix if your model is not listed

If no template is set, or it does not match what your model writes, the thinking reaches Smart Memory together with the answer. The memory lists (long-term, session, arcs) ignore it, because they only read lines that start with a `[type]` tag. Free-form results (profiles, relationship history, the continuity check) can be affected. Setting the right template is recommended for any reasoning model.

Every memory call also gets a generous output limit, so a reasoning model can finish thinking before it answers: the **Generation budget** under [Memory LLM](#memory-llm), 8192 tokens by default.

### Injection Depth Stacking Order

Smart Memory's defaults are designed to layer cleanly alongside SillyTavern's Vector Storage extension. "Depth" is how far a piece of context sits from the AI's response - depth 0 is right before the AI responds, higher numbers sit further back.

| Tier                   | Position          | Notes                                           |
| ---------------------- | ----------------- | ----------------------------------------------- |
| State Ledger           | In-chat @ depth 1 | Current entity state, alongside Perspectives    |
| Perspectives & Secrets | In-chat @ depth 1 | Per-character knowledge block, closest to reply |
| Arcs                   | In-chat @ depth 2 | Shares depth with ST chat vectors intentionally |
| Session                | In-chat @ depth 3 | Just above ST's default vector depth            |
| Scenes                 | In-chat @ depth 6 | Further back - past scene context               |
| Long-term              | After Main Prompt | Near character card                             |
| Short-term             | After Main Prompt | Rolling narrative summary                       |
| Canon                  | After Main Prompt | Stable character history, separate slot         |
| Profiles               | After Main Prompt | State snapshots, near character card            |

The away recap is shown as a popup to the user, not added to the prompt.

If you change ST's vector storage depth, set session memory one higher so it still layers above vectors.

### Memory Prioritisation

When memories would exceed the token budget, Smart Memory scores each entry across several dimensions and trims the lowest-scoring ones first: how permanent the memory is, how important it was rated at extraction time, how recently it was recalled, how many times it has been used, and how confident the system is that it is still true. Relationship and fact entries for long-term memory, and development and scene entries for session memory, are held onto more aggressively since these tend to matter most for story continuity.

For long-term memory the choice is made in two rounds. First a few of the best memories of every type are taken, so that a pile of similar preferences cannot push out the one fact or relationship that matters. Then whatever room is left in the budget is filled with the next-best memories of any type.

### How Supersession Works

Supersession detection runs in two passes. First, a quick pattern check looks for state-change language in the new memory - phrases like "no longer", "became", "healed", "left the", "was captured", and many others cover the most common ways a fact changes in natural language. Second, when two memories score as clearly being about the same topic but no pattern phrase was found (because the phrasing was unusual - "confiscated", "hijacked", etc.), Smart Memory asks the AI directly: is the new memory the same fact again, does it update or replace the old one, or are both true at the same time? One short question, one word answer. A memory that only repeats a stored one is not stored again. Extra model calls only happen when a suspicious pair is found - quiet passes cost nothing extra.

### Macro Injection

Each memory tier exposes a macro token you can place anywhere in a character card field or instruct template. When Smart Memory finds its token in a card, it injects the tier's content at that position instead of using its default injection slot - so you control exactly where each tier appears relative to your own scaffolding.

| Macro                           | Tier                      |
| ------------------------------- | ------------------------- |
| `{{smartmemory-shortterm}}`     | Short-term summary        |
| `{{smartmemory-longterm}}`      | Long-term memories        |
| `{{smartmemory-triggered}}`     | Contextually triggered memories (keyword-matched subset of long-term, re-injected closer to the prompt) |
| `{{smartmemory-session}}`       | Session memories          |
| `{{smartmemory-scenes}}`        | Scene history             |
| `{{smartmemory-arcs}}`          | Story arcs                |
| `{{smartmemory-relationships}}` | Relationship history      |
| `{{smartmemory-canon}}`         | Canon                     |
| `{{smartmemory-profiles}}`      | Profiles                  |
| `{{smartmemory-epistemic}}`     | Perspectives & Secrets    |
| `{{smartmemory-stateledger}}`   | State Ledger              |
| `{{smartmemory-unified}}`       | Unified block (see below) |

Place any token in the **Main Prompt**, **Description**, **Personality summary**, **Scenario**, or **Examples of dialogue** fields of a character card. Smart Memory detects the token automatically and activates macro mode for that tier - no settings change needed.

If you place macros in an **instruct template** rather than a character card, enable **Force macro injection mode** in Configuration (advanced mode). Instruct templates cannot be scanned for auto-detection, so the override is required.

The `{{smartmemory-unified}}` macro is only active when **Unified injection** is also on. It lets you control where the merged block lands in the same way individual tier macros control per-tier placement. Individual tier macros are inactive while unified injection is on - unified owns all tier content.

### Developer Settings

| Setting             | Default | Description                                                                                                                                                                                                      |
| ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verbose logging     | Off     | Print detailed progress to the browser console for extraction, consolidation, and scene detection. Errors are always logged regardless                                                                           |
| Injection refresh period | 1 | Minimum AI messages between long-term and session slot updates. 1 = refresh every message (default). Raise this if you are on a cloud API and want to preserve prompt cache hits between extraction passes - recent events are still visible in chat history during the gap. Note: character and world profiles re-inject every extraction pass regardless of this setting, so enabling profiles alongside a high refresh period will still invalidate the top of the prompt on each pass. Available in advanced mode |
| Unified injection   | Off     | Merges the summary, canon, long-term memories, profiles, scene history, session memories and story arcs into a single block ordered from most stable (canon, long-term) to most immediate (session, arcs). Disables the depth and position settings of those tiers while active. Relationship history, Perspectives & Secrets and state cards keep their own slots. Available in advanced mode |
| Force macro injection mode | Off | Forces macro injection for all tiers. Use when macros are in instruct templates (cannot be auto-detected from card fields). When unified injection is on, activates `{{smartmemory-unified}}` for instruct templates - individual tier macros remain inactive. Leave off for card macros - auto-detection handles them |

---

## Architecture

Not required reading for using the extension. The [architecture diagram](https://senjinthedragon.github.io/Smart-Memory/architecture.html) is a technical overview of Smart Memory's internal structure - intended for developers who want to understand how the tiers, extraction pipeline, and storage system fit together.

---

## Contributors

- **[ravenrevenge](https://github.com/ravenrevenge)** - identified the mobile overlay rendering issue and had the `<dialog>`-based fix ready before it was independently implemented
- **[Avinash99b](https://github.com/Avinash99b)** - tracked down that SillyTavern's prompt-only dry runs were being mistaken for real generations, which made memory passes skip turns; that a failed memory call still moved the extraction position past messages it had not read, and that deleting messages left it pointing past the end of the chat; and that group ids were compared in a way that could miss the group
- **[Maison1234](https://github.com/Maison1234)** - asked for memories that stay with one story when the same narrator card is used for many, which became the "Separate memories in every chat" switch
- **[Doublesubwalfas](https://github.com/Doublesubwalfas)** and **[badiyee85](https://github.com/badiyee85)** - both built a per-chat memory scope of their own (in the lite-Smart-Memory fork and in a pull request) before this one existed
- **Lunar** (on Discord) - pointed out that a wrong scene summary could only be corrected in the chat file, which became the edit and delete buttons in Scene History, and that thinking could only be switched off on a direct Ollama connection, which became the experimental switch for the OpenAI Compatible source

---

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE).
