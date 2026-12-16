// The vault of the search corpus: the notes of notes.ts, and around them 200 generated ones in each
// language, which reuse their first names, cities and subjects, so they compete with the answers. The generator is
// seeded, so every run searches the same files. The idea comes from Kelpie's own evaluation
// (packages/memory/eval, at f033cf3).
import { type MemoryInput, memoryPath, writeMemory } from "../../src/index.ts";
import { type CorpusNote, type Language, NOTES } from "./notes.ts";

const AT = "2026-11-01T00:00:00Z";
const SEED = 203;

type Generated = Omit<CorpusNote, "key">;
type Pick = <T>(list: readonly T[]) => T;

/** A small seeded generator of numbers in [0, 1): mulberry32, as in Kelpie's packages/memory/eval/generate.ts at f033cf3 (MIT). */
export function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * The words of one language. The first names and the cities include those of the notes by hand; the
 * surnames do not, so nobody generated has the full name of a person in them.
 */
interface Words {
  first: readonly string[];
  last: readonly string[];
  cities: readonly string[];
  months: readonly string[];
  jobs: readonly string[];
  hobbies: readonly string[];
  spots: readonly string[];
  streets: readonly string[];
  topics: readonly (readonly [title: string, body: string])[];
  tasks: readonly string[];
  happenings: readonly string[];
  subjects: readonly string[];
}

const WORDS: Record<Language, Words> = {
  pt: {
    first: [
      "Lívia",
      "Nina",
      "Dirce",
      "Otávio",
      "Renata",
      "Jair",
      "Célia",
      "Sônia",
      "Caio",
      "Marta",
      "Plínio",
      "Teresa",
      "Wagner",
      "Iara",
      "Breno",
      "Elisa",
    ],
    last: ["Cardim", "Falcão", "Guerra", "Leme", "Novaes", "Pacheco", "Queiroz", "Sampaio"],
    cities: [
      "Belo Horizonte",
      "Ouro Preto",
      "Coimbra",
      "Salvador",
      "Lavras Novas",
      "Curitiba",
      "Natal",
      "Porto",
    ],
    months: ["janeiro", "março", "maio", "junho", "agosto", "outubro", "dezembro"],
    jobs: [
      "professora de história",
      "eletricista",
      "enfermeiro no hospital municipal",
      "dentista",
      "vendedor de móveis",
      "contadora",
      "motorista de aplicativo",
      "arquiteta",
    ],
    hobbies: [
      "joga xadrez",
      "cria abelhas",
      "pedala aos sábados",
      "canta num coral",
      "faz pão em casa",
      "coleciona selos",
      "tem um cachorro chamado Bolota",
      "torce pelo Bahia",
    ],
    spots: ["Padaria", "Clínica", "Academia", "Restaurante", "Papelaria", "Hospital", "Pousada"],
    streets: ["Rua das Palmeiras", "Avenida Central", "Rua do Porto", "Travessa do Sol"],
    topics: [
      ["Chá", "Prefere chá de hortelã, sem açúcar, depois do jantar."],
      ["Cinema", "Gosta de sessão à tarde, na última fila, sem dublagem."],
      ["Roupa de trabalho", "Camisa lisa e tênis; terno só em casamento."],
      ["Mensagens", "Responde mensagens à noite e não gosta de áudio."],
      ["Hotel", "Pede quarto silencioso, com janela, e café da manhã cedo."],
      ["Compras", "Faz a compra do mês no dia 5 e leva a lista escrita."],
      ["Livros", "Lê romance policial antes de dormir, sempre em papel."],
      ["Almoço", "Almoça ao meio-dia, de preferência comida caseira."],
      ["Trilhas", "Prefere trilha curta, de manhã, e leva água e fruta."],
      ["Aulas", "Estuda melhor de manhã, com a porta fechada."],
    ],
    tasks: [
      "Devolver a furadeira",
      "Renovar o seguro da casa",
      "Marcar o dentista",
      "Pagar a mensalidade do curso",
      "Mandar as fotos da viagem",
      "Levar o relógio para o conserto",
      "Entregar o relatório da reforma",
      "Buscar a encomenda na portaria",
    ],
    happenings: [
      "Aniversário",
      "Mudança",
      "Consulta no hospital",
      "Jantar",
      "Passeio de bicicleta",
      "Casamento",
      "Almoço de domingo",
    ],
    subjects: [
      "a reforma da cozinha",
      "as férias de julho",
      "o preço das passagens",
      "a escola das crianças",
      "o conserto do carro",
      "a entrega dos móveis",
      "o contrato novo",
    ],
  },
  en: {
    first: [
      "Grace",
      "Marcus",
      "Priya",
      "Colin",
      "Hannah",
      "Felix",
      "Moira",
      "Arthur",
      "Beth",
      "Declan",
      "Elena",
      "George",
      "Ivy",
      "Keith",
      "Laura",
      "Simon",
    ],
    last: ["Ashdown", "Barlow", "Carver", "Dunmore", "Ellery", "Fenwick", "Garrick", "Harlow"],
    cities: ["Dublin", "Bristol", "Leeds", "Cork", "Howth", "Lisbon", "York", "Galway"],
    months: ["January", "March", "May", "June", "August", "October", "December"],
    jobs: [
      "history teacher",
      "electrician",
      "nurse at the county hospital",
      "dentist",
      "furniture seller",
      "accountant for a bakery",
      "taxi driver",
      "designer of book covers",
    ],
    hobbies: [
      "plays chess",
      "keeps bees",
      "runs on Saturdays",
      "sings in a choir",
      "bakes bread at home",
      "collects stamps",
      "has a dog called Biscuit",
      "restores old radios",
    ],
    spots: ["Bakery", "Clinic", "Gym", "Restaurant", "Bookshop", "Office", "Guest house"],
    streets: ["Park Road", "Station Street", "Harbour Lane", "Church Row"],
    topics: [
      ["Tea", "Likes mint tea, no sugar, after dinner."],
      ["Cinema", "Goes to the afternoon show, last row, never dubbed."],
      ["Work clothes", "A plain shirt and trainers; a suit only for weddings."],
      ["Messages", "Answers messages at night and dislikes voice notes."],
      ["Trains", "Books a window seat in the quiet coach."],
      ["Shopping", "Does the monthly shop on the fifth, with a written list."],
      ["Books", "Reads crime novels before bed, always on paper."],
      ["Lunch", "Eats lunch at noon, and would rather have soup."],
      ["Hikes", "Prefers a short hike in the morning, with water and fruit."],
      ["Lessons", "Studies better in the morning, with the door closed."],
    ],
    tasks: [
      "Return the drill",
      "Renew the house insurance",
      "Book the dentist",
      "Pay the course fee",
      "Send the photos of the trip",
      "Take the watch to be repaired",
      "Hand in the report on the works",
      "Pick up the parcel at the front desk",
    ],
    happenings: [
      "Birthday",
      "House move",
      "Hospital visit",
      "Dinner",
      "Boat trip",
      "Wedding",
      "Sunday lunch",
    ],
    subjects: [
      "the kitchen works",
      "the summer holidays",
      "the price of the flights",
      "the children's school",
      "the car repair",
      "the furniture delivery",
      "the new contract",
    ],
  },
};

const DAYS = Array.from({ length: 28 }, (_, at) => at + 1);

type Maker = (words: Words, pick: Pick, at: number, language: Language) => Generated;

const name = (words: Words, pick: Pick) => `${pick(words.first)} ${pick(words.last)}`;
const day = (at: number) => `2026-${pad((at % 10) + 1)}-${pad(((at * 7) % 28) + 1)}`;

const MAKERS: readonly [count: number, make: Maker][] = [
  [
    60,
    (words, pick, _at, language) => {
      const who = name(words, pick);
      const city = pick(words.cities);
      const born = pick(DAYS);
      const month = pick(words.months);
      return {
        language,
        kind: "person",
        title: who,
        body:
          language === "pt"
            ? `Trabalha como ${pick(words.jobs)} e mora em ${city}. Aniversário em ${born} de ${month}. Nas horas livres, ${pick(words.hobbies)}.`
            : `Works as a ${pick(words.jobs)} and lives in ${city}. Birthday on ${born} ${month}. In spare time, ${pick(words.hobbies)}.`,
        entities: [who, city],
      };
    },
  ],
  [
    30,
    (words, pick, at, language) => {
      const spot = `${pick(words.spots)} ${pick(words.last)}`;
      const city = pick(words.cities);
      const street = `${pick(words.streets)}, ${10 + at}`;
      return {
        language,
        kind: "place",
        title: spot,
        body:
          language === "pt"
            ? `Fica na ${street}, em ${city}. Abre às ${7 + (at % 4)}h e fecha às ${17 + (at % 5)}h. Quem atende é ${name(words, pick)}.`
            : `At ${street}, in ${city}. Opens at ${7 + (at % 4)}:00 and closes at ${17 + (at % 5)}:00. Ask for ${name(words, pick)}.`,
        entities: [spot, city],
      };
    },
  ],
  [
    30,
    (words, pick, _at, language) => {
      const who = name(words, pick);
      const [topic, body] = pick(words.topics);
      return {
        language,
        kind: "preference",
        title: language === "pt" ? `${topic} de ${who}` : `${topic} for ${who}`,
        body,
        entities: [who],
      };
    },
  ],
  [
    30,
    (words, pick, at, language) => {
      const who = name(words, pick);
      const task = pick(words.tasks);
      return {
        language,
        kind: "commitment",
        title: `${task} (${who})`,
        body:
          language === "pt"
            ? `${task}: combinado com ${who} até ${1 + (at % 28)} de ${pick(words.months)} de 2027.`
            : `${task}: agreed with ${who}, by ${1 + (at % 28)} ${pick(words.months)} 2027.`,
        entities: [who],
      };
    },
  ],
  [
    25,
    (words, pick, at, language) => {
      const who = name(words, pick);
      const what = pick(words.happenings);
      const city = pick(words.cities);
      return {
        language,
        kind: "event",
        title: language === "pt" ? `${what} de ${who}` : `${what} with ${who}`,
        date: day(at),
        body:
          language === "pt"
            ? `Foi em ${city}, e ${pick(words.first)} também estava. Todos voltaram cedo.`
            : `It was in ${city}, and ${pick(words.first)} was there too. Everyone left early.`,
        entities: [who, city],
      };
    },
  ],
  [
    25,
    (words, pick, at, language) => {
      const subject = pick(words.subjects);
      return {
        language,
        kind: "session",
        title: language === "pt" ? `Conversa sobre ${subject}` : `Chat about ${subject}`,
        date: day(at + 3),
        body:
          language === "pt"
            ? `O Tiago falou com ${name(words, pick)} sobre ${subject}. Ficou de responder na ${pick(["segunda", "quarta", "sexta"])}.`
            : `Tiago talked to ${name(words, pick)} about ${subject}. He will answer on ${pick(["Monday", "Wednesday", "Friday"])}.`,
      };
    },
  ],
];

/** The generated notes of both languages, always the same ones. */
export function generatedNotes(): Generated[] {
  const random = mulberry32(SEED);
  const pick: Pick = (list) => {
    const picked = list[Math.floor(random() * list.length)];
    if (picked === undefined) throw new Error("an empty list of words");
    return picked;
  };
  return (["pt", "en"] as const).flatMap((language) =>
    MAKERS.flatMap(([count, make]) =>
      Array.from({ length: count }, (_, at) => make(WORDS[language], pick, at, language)),
    ),
  );
}

const inputOf = (note: Generated): MemoryInput => ({
  scope: note.scope ?? "global",
  kind: note.kind,
  title: note.title,
  body: note.body,
  level: "explicit",
  confidence: 0.9,
  ...(note.entities ? { entities: note.entities } : {}),
  ...(note.invalidAt ? { invalidAt: note.invalidAt } : {}),
});

/**
 * Every file of the corpus by its path, and the path of each note written by hand by its key. A
 * note's `aliases` go in as the owner adds them in Obsidian, in a line right after the opening
 * `---` (#103). `aliases: false` leaves them out, and `generated: false` the generated notes.
 */
export async function corpusVault(
  options: { aliases?: boolean; generated?: boolean } = {},
): Promise<{
  files: Record<string, string>;
  paths: ReadonlyMap<string, string>;
}> {
  const { aliases = true, generated = true } = options;
  const files: Record<string, string> = {};
  const paths = new Map<string, string>();
  const add = async (note: Generated): Promise<string> => {
    const base = memoryPath(note.scope ?? "global", note.kind, note.title, note.date);
    let path = base;
    for (let copy = 2; path in files; copy++) path = base.replace(/\.md$/, `-${copy}.md`);
    const { text } = await writeMemory(inputOf(note), { at: AT });
    files[path] =
      aliases && note.aliases
        ? text.replace(
            /^---\n/,
            `---\naliases: [${note.aliases.map((name) => JSON.stringify(name)).join(", ")}]\n`,
          )
        : text;
    return path;
  };
  for (const note of NOTES) paths.set(note.key, await add(note));
  if (generated) for (const note of generatedNotes()) await add(note);
  return { files, paths };
}
