// Shared group Malice packs loaded on demand alongside monster statblocks.
export const maliceUrls = import.meta.glob<string>("../generated/rules/malice/*.json", {
  query: "?url&no-inline",
  import: "default",
  eager: true,
});
