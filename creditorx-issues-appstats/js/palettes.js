// Platform and Tier 2 owner palettes.

const PLATFORM_COLOR_MAP = {
  Android: "#11a86a",
  iOS: "#1aa8ee",
  Unknown: "#696969",
};

const TIER_2_OWNER_COLOR_MAP = {
  Engel: "#1aa8ee",
  Odana: "#11a86a",
  Diana: "#b06fe0",
  "E+O": "#cdaa56",
  "E+D": "#3fc7c7",
  "O+D": "#e08f3f",
  "E+O+D": "#e0473f",
  Patricia: "#e0609e",
  "E+P": "#7a8be0",
  "O+P": "#8ac04a",
  "D+P": "#c9a0e8",
  "E+O+P": "#d4c04a",
  "E+D+P": "#5fb0e0",
  "O+D+P": "#e0805f",
  "E+O+D+P": "#a83a3a",
  "No match": "#696969",
};

// Notes in "Tier 2 Comments" and/or "Dev Team comments" (Dev Team Comments
// is the older column that served the same purpose before Tier 2 Comments
// existed) are tagged with "O:" (Odana), "E:" (Engel), "D-"/"D -" (Diana),
// or "P:" (Patricia). Markers must start a line or follow whitespace so we
// don't match the letters mid-word.
const TIER_2_OWNER_MARKER_O = /(?:^|\n|\s)O:/;

const TIER_2_OWNER_MARKER_E = /(?:^|\n|\s)E:/;

const TIER_2_OWNER_MARKER_D = /(?:^|\n|\s)D\s?-/;

const TIER_2_OWNER_MARKER_P = /(?:^|\n|\s)P:/;

// Single source of truth for Tier 2 owners. Order here defines the order of
// combination labels ("E+O+D+P"). To add a person: add an entry here, a color
// for each new label in TIER_2_OWNER_COLOR_MAP, and a toggle in index.html.
const TIER_2_OWNERS = [
  { name: "Engel", initial: "E", flag: "hasEngel", marker: TIER_2_OWNER_MARKER_E },
  { name: "Odana", initial: "O", flag: "hasOdana", marker: TIER_2_OWNER_MARKER_O },
  { name: "Diana", initial: "D", flag: "hasDiana", marker: TIER_2_OWNER_MARKER_D },
  { name: "Patricia", initial: "P", flag: "hasPatricia", marker: TIER_2_OWNER_MARKER_P },
];

// Label for a set of owners: the full name for one person, initials joined
// with "+" for several, "No match" for none.
function getTier2OwnerLabel(owners) {
  if (owners.length === 0) {
    return "No match";
  }
  if (owners.length === 1) {
    return owners[0].name;
  }
  return owners.map((owner) => owner.initial).join("+");
}

// Every label a matched issue can get, in display order: single owners first,
// then combinations by size (E+O, E+D, ..., E+O+D+P).
const TIER_2_KNOWN_OWNER_LABELS = (() => {
  const combos = [];
  for (let mask = 1; mask < 1 << TIER_2_OWNERS.length; mask += 1) {
    combos.push(TIER_2_OWNERS.filter((_, index) => mask & (1 << index)));
  }
  combos.sort((a, b) => a.length - b.length);
  return combos.map(getTier2OwnerLabel);
})();
