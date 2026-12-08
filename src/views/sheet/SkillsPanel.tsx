import { memo } from "react";
import { useLocale } from "../../i18n/locale";
import { Button, Chip, Panel } from "../../components/ui";
import { Icon } from "../../components/Icons";
import { SKILL_GROUPS, SKILL_GROUP_TONES, SKILL_ORIGINALS } from "../../data/skills";
import { useApp } from "../../state/AppContext";
import "./SkillsPanel.css";

const KNOWN_SKILLS = new Set(SKILL_GROUPS.flatMap((group) => group.skills));

/** Навыки героя рядом с характеристиками. */
export const SkillsPanel = memo(function SkillsPanel() {
  const { t, locale } = useLocale();
  const { character, goTo, readOnly } = useApp();
  const selected = new Set(character.skills);
  const groups = SKILL_GROUPS.map((group) => ({
    ...group,
    items: group.skills.filter((skill) => selected.has(skill)),
  })).filter((group) => group.items.length > 0);
  const extras = character.skills.filter((skill) => !KNOWN_SKILLS.has(skill));
  return (
    <Panel
      title={t("Навыки", "Skills")}
      icon="check"
      className="skills-panel"
      actions={!readOnly && (
        <Button size="sm" variant="ghost" icon="edit" iconOnly aria-label={t("Изменить навыки", "Edit skills")} title={t("Изменить навыки", "Edit skills")} onClick={() => goTo("development")} />
      )}
    >
      {character.skills.length === 0 ? (
        <div className="skills-empty">
          <Icon name="check" size={20} />
          {readOnly ? <span className="muted">{t("Нет выбранных навыков.", "No skills selected.")}</span> : (
            <Button size="sm" variant="soft" onClick={() => goTo("development")}>
              {t("Выбрать навыки", "Choose skills")}
            </Button>
          )}
        </div>
      ) : (
        <div className="sheet-skills">
          {groups.map((group) => (
            <section className="sheet-skill-group" key={group.key}>
              <span className="eyebrow">{locale === "en" ? ({ crafting: "Crafting", exploration: "Exploration", interpersonal: "Interpersonal", intrigue: "Intrigue", lore: "Lore" } as const)[group.key] : group.label}</span>
              <div className="sheet-skill-chips">
                {group.items.map((skill) => (
                  <Chip key={skill} tone={SKILL_GROUP_TONES[group.key]}>
                    {locale === "en" ? SKILL_ORIGINALS[skill]?.originalName || skill : skill}
                  </Chip>
                ))}
              </div>
            </section>
          ))}
          {extras.length > 0 && (
            <section className="sheet-skill-group">
              <span className="eyebrow">{t("Другие", "Other")}</span>
              <div className="sheet-skill-chips">
                {extras.map((skill) => (
                  <Chip key={skill}>{skill}</Chip>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </Panel>
  );
});
