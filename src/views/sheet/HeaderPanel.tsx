import { useLocale } from "../../i18n/locale";
import { identityLabel, titleLabel } from "../../rules/consumer-identity-labels";
import { classPreset } from "../../data/classes";
import { lazy, Suspense, useState } from "react";
import { Icon } from "../../components/Icons";
import { Button } from "../../components/ui";
import { useApp } from "../../state/AppContext";
import { ancestryCodexHref, careerCodexHref, classCodexHref } from "../../lib/sheet-codex-links";
import { ProgressPanel } from "./ProgressPanel";
import { Portrait } from "./Portrait";

const HeaderDomainChoices = lazy(() =>
  import("./HeaderDomainChoices").then((module) => ({
    default: module.HeaderDomainChoices,
  })),
);

const CENSOR_DOMAIN_LABELS: Record<string, string> = {
  "censor.domain.sozdanie": "Созидание",
  "censor.domain.smert": "Смерть",
  "censor.domain.sudba": "Судьба",
  "censor.domain.znanie": "Знание",
  "censor.domain.zhizn": "Жизнь",
  "censor.domain.lyubov": "Любовь",
  "censor.domain.priroda": "Природа",
  "censor.domain.zashchita": "Защита",
  "censor.domain.burya": "Буря",
  "censor.domain.solnce": "Солнце",
  "censor.domain.khitrost": "Хитрость",
  "censor.domain.voyna": "Война",
};

function censorSelectedDomain(selections?: Record<string, string>): string {
  if (!selections) return "";
  for (const [key, value] of Object.entries(selections)) {
    if (key.toLowerCase() === "censor.domain" && typeof value === "string") {
      return CENSOR_DOMAIN_LABELS[value] ?? value;
    }
  }
  return "";
}

export function HeaderPanel({ compact = false }: { compact?: boolean }) {
  const { t, locale } = useLocale();
  const [expanded, setExpanded] = useState(false);
  const { character } = useApp();
  const className = locale === "en" ? classPreset(character.className)?.originalName || character.className : character.className;
  const titles = character.inventory.filter(
    (item) => item.category === "title",
  );
  const needsDomainChoices =
    character.className === "Цензор" || character.className === "Проводник";
  const censorDomain =
    character.className === "Цензор"
      ? censorSelectedDomain(character.automation?.classFeatureSelections)
      : "";
  const censorDomainLabel = censorDomain
    ? identityLabel(censorDomain, locale, "Проводник")
    : t("не выбран", "not selected");
  return (
    <header className={`sheet-header${compact ? " is-compact" : ""}`}>
      {compact && (
        <div className="sheet-compact-identity">
          <Portrait />
          <div>
            <h1>{character.name}</h1>
            <p>
              {className} · {t(`${character.level}-й уровень`, `Level ${character.level}`)}
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            icon={expanded ? "minus" : "chevron-down"}
            iconOnly
            aria-label={expanded ? t("Свернуть сведения о герое", "Collapse hero details") : t("Развернуть сведения о герое", "Expand hero details")}
            aria-controls="hero-identity-details"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? t("Свернуть", "Collapse") : t("О герое", "About hero")}
          </Button>
        </div>
      )}
      {(!compact || expanded) && (
        <div id="hero-identity-details">
          <div className="sheet-identity-heading">
            {!compact && <Portrait />}
            <div className="sheet-identity-body">
              {!compact && <h1>{character.name}</h1>}
              <div className="sheet-identity-summary">
                {character.ancestry && (
                  <a href={ancestryCodexHref(character.ancestry)}>
                    {identityLabel(character.ancestry, locale)}
                  </a>
                )}
                {character.className && (
                  <>
                    <span aria-hidden="true">/</span>
                    <a href={classCodexHref(character.className)}>
                      {className}
                    </a>
                  </>
                )}
                {character.subclass && <span>· {character.subclass.split(", ").map(value => identityLabel(value, locale, character.className)).join(", ")}</span>}
                {character.career && (
                  <>
                    <span aria-hidden="true">/</span>
                    <a href={careerCodexHref(character.career)}>{identityLabel(character.career, locale)}</a>
                  </>
                )}
                {needsDomainChoices && (
                  <Suspense
                    fallback={
                      character.className === "Цензор" ? (
                        <div className="sheet-domain-chip-wrap">
                          <button
                            type="button"
                            className="sheet-domain-chip"
                            aria-haspopup="menu"
                            aria-expanded={false}
                            aria-label={t(`Домен: ${censorDomainLabel}`, `Domain: ${censorDomainLabel}`)}
                          >
                            <span className="sheet-domain-chip-label">{t("Домен", "Domain")}</span>
                            <span className="sheet-domain-chip-value">{censorDomainLabel}</span>
                            <Icon name="chevron-down" size={12} />
                          </button>
                        </div>
                      ) : null
                    }
                  >
                    <HeaderDomainChoices key={character.id} />
                  </Suspense>
                )}
              </div>
              {titles.length > 0 && (
                <ul className="sheet-identity-titles" aria-label={t("Титулы", "Titles")}>
                  {titles.map((title) => (
                    <li key={title.id}>{titleLabel(title, locale) || t("Без названия", "Untitled")}</li>
                  ))}
                </ul>
              )}
            </div>
            <div className="sheet-header-progress">
              <ProgressPanel />
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
