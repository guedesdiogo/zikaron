// The questions of the search corpus, as a person would type them, and the notes that answer each
// one. Written before the first measurement: see notes.ts.
import type { Language } from "./notes.ts";

/**
 * What a question tests: a fact in the note's own words; the same fact in other words; a fact that
 * changed, with an older note that still says the old one; an answer that takes two notes; how
 * something is done or why it was decided; an answer written in the other language; a note asked
 * about by its alias, another name the owner gives it (#103).
 */
export type About =
  | "fact"
  | "paraphrase"
  | "update"
  | "two-notes"
  | "procedure"
  | "other-language"
  | "alias";

export interface CorpusQuestion {
  /** `pt-01`, `en-01`. */
  id: string;
  language: Language;
  about: About;
  text: string;
  /** Keys of the notes that answer it: any one, or every one with `needs: "all"`. */
  answers: readonly string[];
  needs?: "all";
}

type Row = [about: About, text: string, ...answers: string[]];

const numbered = (language: Language, rows: readonly Row[]): CorpusQuestion[] =>
  rows.map(([about, text, ...answers], at) => ({
    id: `${language}-${String(at + 1).padStart(2, "0")}`,
    language,
    about,
    text,
    answers,
    ...(about === "two-notes" ? { needs: "all" as const } : {}),
  }));

export const QUESTIONS: readonly CorpusQuestion[] = [
  ...numbered("pt", [
    ["fact", "Quando é o aniversário da Lívia?", "livia"],
    ["fact", "A Nina é alérgica a quê?", "nina"],
    ["fact", "Que remédio a minha mãe toma para o diabetes?", "dirce"],
    ["fact", "Para que time o Otávio torce?", "otavio"],
    ["fact", "Em que hospital a Renata trabalha?", "renata"],
    ["fact", "Quem guarda a chave reserva do apartamento?", "jair"],
    ["fact", "Como se chama o papagaio do vizinho?", "jair"],
    ["fact", "Qual é a rede sem fio dos visitantes da empresa?", "oficina"],
    ["fact", "O celular pega no chalé de Lavras Novas?", "chale"],
    ["fact", "Até que horas eu tomo café?", "cafe"],
    ["fact", "Até quando tenho que levar a Amora para vacinar?", "vacina"],
    ["fact", "Quando eu mando o relatório da Cooperativa Girassol?", "relatorio"],
    ["fact", "Em que dia vence o condomínio?", "casa"],
    ["fact", "Em que hospital a Dirce operou o joelho?", "cirurgia"],
    ["paraphrase", "Corredor ou janela, qual eu prefiro?", "voos"],
    ["paraphrase", "Posso servir moqueca de camarão para a esposa do meu sócio?", "renata"],
    ["paraphrase", "Qual é a melhor hora para marcar uma conversa de trabalho?", "reunioes"],
    ["paraphrase", "O que eu compro de presente para a minha afilhada?", "nina"],
    ["paraphrase", "Como eu me locomovo pela cidade?", "carro"],
    ["paraphrase", "Que tempero eu detesto?", "comida"],
    ["paraphrase", "Onde eu estaciono a bike quando vou trabalhar?", "oficina"],
    ["paraphrase", "Quem cuidou da mamãe depois da operação?", "cirurgia"],
    ["update", "Onde eu moro?", "casa"],
    ["update", "Em que rua fica o meu apartamento hoje?", "casa"],
    ["update", "Para onde eu vou nas férias de janeiro?", "ferias"],
    ["update", "Por que desistimos de Salvador nas férias?", "ferias"],
    ["update", "Eu ainda como carne?", "comida"],
    ["update", "Qual é o meu prato preferido?", "comida"],
    ["two-notes", "Em que hospital trabalha a esposa do meu sócio?", "otavio", "renata"],
    ["two-notes", "Em que cidade mora a mãe da minha afilhada?", "nina", "livia"],
    [
      "two-notes",
      "Quem eu aviso antes de viajar, e em que apartamento ele mora?",
      "antes-de-viajar",
      "jair",
    ],
    ["two-notes", "Nas férias eu fico na casa de quem, e em que ela trabalha?", "ferias", "livia"],
    ["two-notes", "Qual é a idade da menina que mora em Coimbra?", "livia", "nina"],
    ["procedure", "Como eu emito uma nota fiscal?", "nota-fiscal"],
    ["procedure", "Qual é a alíquota da nota fiscal da Oficina Maré?", "nota-fiscal"],
    ["procedure", "O que eu preciso fazer em casa antes de viajar?", "antes-de-viajar"],
    ["procedure", "Por que eu vendi o Fiesta?", "carro"],
    ["other-language", "Quem é a minha contadora dos contratos de fora?", "hannah"],
    ["other-language", "Que banco de dados o Lighthouse usa?", "database"],
    ["other-language", "Em que cidade a Grace mora?", "grace"],
    ["alias", "Onde mora a Celinha?", "celia"],
    ["alias", "Quem toma conta do Recanto?", "chacara"],
    ["alias", "Por que começou a Operação Tamarindo?", "estoque"],
  ]),
  ...numbered("en", [
    ["fact", "When is Grace's birthday?", "grace"],
    ["fact", "Which days does Priya work?", "priya"],
    ["fact", "What does Colin restore?", "colin"],
    ["fact", "When does Hannah want the receipts?", "hannah"],
    ["fact", "What is the name of Felix's dog?", "felix"],
    ["fact", "What is the address of the Northwind office in Dublin?", "dublin-office"],
    ["fact", "Which locker do I use at the climbing gym?", "climbing-gym"],
    ["fact", "How late is the climbing gym open?", "climbing-gym"],
    ["fact", "Which keyboard switches do I use?", "keyboard"],
    ["fact", "When is the Lighthouse demo?", "lighthouse-demo"],
    ["fact", "Which book do I have to give back to Grace?", "book-return"],
    ["fact", "Who do visitors sign in with at the front desk?", "dublin-office"],
    ["fact", "What did I make at the bookbinding workshop?", "workshop"],
    ["fact", "Which marathon is Felix training for?", "felix"],
    ["paraphrase", "What should play in the background when I need to concentrate?", "focus-music"],
    ["paraphrase", "How should you format a reply to me?", "answers-style"],
    ["paraphrase", "Which room should I request when booking accommodation?", "hotels"],
    ["paraphrase", "Can I bring my kitten when I visit the designer?", "priya"],
    ["paraphrase", "Who could help me fix an old sailing dinghy?", "colin"],
    ["paraphrase", "What is the quickest way to reach my old teacher?", "grace"],
    ["paraphrase", "Why did I change the way I type?", "keyboard"],
    ["paraphrase", "Where can I take a friend to exercise without paying?", "climbing-gym"],
    ["update", "Where does Marcus work now?", "marcus"],
    ["update", "What is Marcus Webb's current job?", "marcus"],
    ["update", "Which account do invoices in euros go to?", "bank"],
    ["update", "Why did we leave Castle Bank?", "bank"],
    ["update", "Where does Lighthouse store its data?", "database"],
    ["update", "Are we still using Postgres for Lighthouse?", "database"],
    ["two-notes", "Where does the husband of our lead designer work?", "priya", "colin"],
    [
      "two-notes",
      "Who signs off the screens before a release, and in which city is she?",
      "release-steps",
      "priya",
    ],
    [
      "two-notes",
      "Who gets my travel expenses, and at which desk does she sit?",
      "expenses",
      "dublin-office",
    ],
    [
      "two-notes",
      "Whose book do I have to return, and where does she live?",
      "book-return",
      "grace",
    ],
    [
      "two-notes",
      "Who went to the workshop with me, and what tools did he lend me?",
      "workshop",
      "colin",
    ],
    ["procedure", "How do we ship a Lighthouse build?", "release-steps"],
    ["procedure", "How do I claim travel expenses?", "expenses"],
    ["procedure", "On which day do we freeze the branch?", "release-steps"],
    ["procedure", "Why did we choose SQLite for Lighthouse?", "database"],
    ["other-language", "What is my niece Nina allergic to?", "nina"],
    [
      "other-language",
      "Where does my business partner Otávio's company have its office?",
      "oficina",
    ],
    ["other-language", "How do I take my coffee?", "cafe"],
    ["alias", "Where does Nan live?", "moira"],
    ["alias", "Who looks after the Burrow?", "farm"],
    ["alias", "Why did Project Kestrel start?", "kestrel"],
  ]),
];
