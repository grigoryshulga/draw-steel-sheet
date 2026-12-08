import { searchText } from "./codex";

/**
 * Компактная таблица ссылок Кодекса для шапки листа героя.
 * Позволяет `HeaderPanel` строить ссылки на происхождение, класс и карьеру
 * без статического импорта `navigation.json` (1+ МиБ).
 */
const ANCESTRY_ARTICLE_IDS: Record<string, string> = {
  дьявол: "0402",
  "драконий рыцарь": "0403",
  дварф: "0404",
  "лесной эльф": "0405",
  "высший эльф": "0406",
  хакаан: "0407",
  человек: "0408",
  меманек: "0409",
  орк: "0410",
  полдер: "0411",
  ревенант: "0412",
  "рейдер времени": "0413",
  таурус: "0414",
  ящер: "0415",
};

const CAREER_ARTICLE_IDS: Record<string, string> = {
  агент: "0601",
  аристократ: "0602",
  гладиатор: "0603",
  исследователь: "0604",
  исполнитель: "0605",
  лесничий: "0606",
  моряк: "0607",
  мудрец: "0608",
  нищий: "0609",
  политик: "0610",
  послушник: "0611",
  преступник: "0612",
  работник: "0613",
  ремесленник: "0614",
  солдат: "0615",
  страж: "0616",
  "ученик мага": "0617",
  фермер: "0618",
};

const CLASS_LEVEL_1_ARTICLE_IDS: Record<string, string> = {
  Неистовый: "0801",
  Нуль: "0811",
  Призыватель: "0821",
  Проводник: "0831",
  Тактик: "0841",
  Талант: "0851",
  Тень: "0861",
  Трубадур: "0871",
  Цензор: "0881",
  Элементалист: "0891",
};

export function ancestryCodexHref(ancestry: string): string {
  const id = ANCESTRY_ARTICLE_IDS[searchText(ancestry)];
  return id ? `#/codex/${id}` : "#/codex";
}

export function careerCodexHref(career: string): string {
  const id = CAREER_ARTICLE_IDS[searchText(career)];
  return id ? `#/codex/${id}` : "#/codex";
}

export function classCodexHref(className: string): string {
  const id = CLASS_LEVEL_1_ARTICLE_IDS[className];
  return id ? `#/codex/${id}` : "#/codex/0701";
}
