/**
 * Example prompts typed into the empty new-chat composer. They are grouped by
 * moment so the suggestion can match the time of day or the day of the week.
 * Keep each under ~70 characters so the typing loop stays snappy.
 */

export type PromptMoment =
  | "lateNight"
  | "morning"
  | "afternoon"
  | "evening"
  | "weekend"
  | "monday"
  | "friday";

const GENERAL: string[] = [
  "Make an obby with 10 checkpoints and a lava floor",
  "Add a double jump that feels floaty but fair",
  "Build a shop GUI with tabs, prices and a buy button",
  "Why does my script say 'attempt to index nil'?",
  "Create a day and night cycle that lasts 12 minutes",
  "Add a sprint key with a stamina bar",
  "Turn this part into a bouncy trampoline",
  "Make a leaderboard that saves coins between sessions",
  "Build a spooky forest with fog and flickering lights",
  "Add footstep sounds that change with the material",
  "Write a round system with intermission and voting",
  "Create a pet that follows the player around",
  "Make doors that open when a player walks near",
  "Add a health bar above every NPC",
  "Build a simple tycoon with a dropper and conveyor",
  "Make the camera shake when the player lands hard",
  "Add a kill brick that respawns at the last checkpoint",
  "Create a spinning coin pickup with a sparkle effect",
  "Script a sword with a swing animation and cooldown",
  "Build a lobby with a teleporter to the game",
  "Add a settings menu with volume and graphics sliders",
  "Make a day-one tutorial that points to the first goal",
  "Clean up my Workspace and group everything sensibly",
  "Find every script that uses wait() and modernize it",
  "Add a rain effect that follows the camera",
  "Make a vending machine that sells a drink for 5 coins",
  "Create a moving platform that goes back and forth",
  "Add a minimap that shows other players as dots",
  "Make a zipline between these two towers",
  "Build a castle gate that opens with a lever",
  "Write a datastore wrapper with retries and session locking",
  "Add a daily reward with a 24 hour timer",
  "Make a tool that places a block where I click",
  "Replace these Parts with a single union",
  "Add a loading screen with a progress bar and tips",
  "Create a boss with three attack phases",
  "Make a custom chat command: /spawn pet",
  "Add a glow to every neon part and tune the bloom",
  "Build a racing track with lap counting",
  "Script a ladder that the player can climb smoothly",
  "Make an elevator that stops on three floors",
  "Why is my RemoteEvent not firing on the server?",
  "Add a victory screen with confetti",
  "Give every player a random team color on join",
  "Build a cozy cabin interior with warm lighting",
  "Make a gravity zone where players float",
  "Turn my cube into a rolling ball the player can ride",
  "Add a cooldown ring on the ability button",
  "Write a quest system with three starter quests",
  "Make fire that spreads to nearby wooden parts",
  "Optimize my map, it lags on mobile",
  "Add a trading system between two players",
  "Create a fishing minigame with a bobber",
  "Build a haunted house with a creaky door sound",
  "Generate a low-poly island with palm trees",
  "Add a grapple hook that attaches to walls",
  "Make a wall-run mechanic that is easy to chain",
  "Add a rewind ability that undoes the last 3 seconds",
  "Make NPCs that wander and wave at players",
  "Fix the weird jitter on my moving platform",
  "Add an inventory with drag and drop slots",
  "Review my scripts for exploits",
  "Add a teleport pad with a swirling particle effect",
  "Make a satisfying hit effect with a tiny freeze frame",
  "Script a safe zone where combat is disabled",
  "Add an emote wheel on the B key",
  "Build a water park with a slide that actually works",
  "Make a rhythm game where parts fall to the beat",
  "Add a spectate mode for eliminated players",
  "Create a snowy mountain with a cozy lodge at the top",
  "Make a parkour course that gets harder gradually",
  "Add checkpoints that remember the player's best time",
  "Create a cutscene that pans over the map at start",
  "Add a pickup that doubles speed for 5 seconds",
  "Make a trap door that falls when stepped on",
  "Write a spawn system that avoids enemy players",
  "Convert my LocalScript logic into a ModuleScript",
  "Explain how this script works, line by line",
  "Add a custom cursor that changes over buttons",
  "Make the sky look like a sunset forever",
  "Build a market stall that animates when you buy",
  "Make a magic wand that shoots a glowing orb",
  "Add a ping indicator to the top corner",
  "Give my game a polished UI theme, rounded and soft",
  "Create a treasure chest that opens with a creak and a glow",
  "Make a space station with low gravity",
];

const BY_MOMENT: Record<PromptMoment, string[]> = {
  lateNight: [
    "It's late, but one more feature won't hurt",
    "Quiet night. Let's finally fix that bug",
    "Add a moonlit atmosphere with soft stars",
    "Night shift: tidy up the scripts nobody wants to touch",
    "Make the whole map glow at night with lanterns",
    "Can't sleep? Let's build a ghost town",
    "Add fireflies that drift through the forest after dark",
    "Midnight idea: a lighthouse that sweeps the sea",
    "Make a lo-fi rooftop to chill on at 2am",
    "Add a campfire with crackling sound and warm light",
  ],
  morning: [
    "Good morning. What are we building today?",
    "Start the day by fixing the bug from yesterday",
    "Add a sunrise that slowly warms the whole map",
    "Fresh start: plan the first playable loop",
    "Make a cozy morning cafe with steam on the cups",
    "Coffee first, then add that boss fight",
    "Review yesterday's changes and flag anything risky",
    "Add birds that chirp as the sun comes up",
  ],
  afternoon: [
    "Afternoon push: polish the main menu",
    "Add some juice: screen shake, sparkles, pop-ups",
    "Playtest time. Find what breaks first",
    "Make the afternoon light golden and long",
    "Tackle the one feature on the to-do list that scares you",
    "Speed up the slow parts of my game",
  ],
  evening: [
    "Evening build: a lantern-lit village",
    "Wind down by adding small details to the map",
    "Add a golden-hour sky and long shadows",
    "Add ambient crickets and a gentle breeze",
    "One last tweak before calling it a night",
    "Make the sunset change the world's mood",
  ],
  weekend: [
    "Weekend project: a tiny game in one sitting",
    "No rush. Prototype something weird and fun",
    "Build a game jam idea from scratch today",
    "Weekend vibes: a chill beach hangout spot",
    "Try a wild mechanic you've been thinking about",
    "Let's make something you can show friends tonight",
  ],
  monday: [
    "Monday reset: clean up last week's mess",
    "Plan this week's updates for the game",
    "New week, new feature. Where do we start?",
    "Fix the top three bugs before anything else",
  ],
  friday: [
    "Friday ship: get the update ready to publish",
    "Last bug of the week, let's squash it",
    "Add something fun to launch before the weekend",
    "Final pass before publishing: check for errors",
  ],
};

/** The hour/day buckets that apply right now, most specific first. */
export function currentMoments(now: Date = new Date()): PromptMoment[] {
  const hour = now.getHours();
  const day = now.getDay();
  const moments: PromptMoment[] = [];
  if (hour >= 23 || hour < 5) moments.push("lateNight");
  else if (hour < 12) moments.push("morning");
  else if (hour < 17) moments.push("afternoon");
  else moments.push("evening");
  if (day === 0 || day === 6) moments.push("weekend");
  else if (day === 1) moments.push("monday");
  else if (day === 5) moments.push("friday");
  return moments;
}

/**
 * A shuffled queue where situational prompts are overrepresented but never the
 * only thing shown: roughly every other prompt fits the moment.
 */
export function buildPromptQueue(now: Date = new Date()): string[] {
  const situational = shuffle(currentMoments(now).flatMap((moment) => BY_MOMENT[moment]));
  const general = shuffle(GENERAL);
  const queue: string[] = [];
  // Open with something that fits the moment, then alternate.
  let s = 0;
  let g = 0;
  while (s < situational.length || g < general.length) {
    if (s < situational.length) queue.push(situational[s++]);
    if (g < general.length) queue.push(general[g++]);
    if (g < general.length) queue.push(general[g++]);
  }
  return queue;
}

function shuffle<T>(items: readonly T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
