// The notes of the search corpus that its questions are about: a fictional owner, Tiago Reis, who
// writes in Portuguese and in English. Every person, place and company here is invented. vault.ts
// surrounds these notes with generated ones, and questions.ts names them by key.
//
// These notes and the questions were written before the first measurement. Changing either one
// changes the hash in floor.json, and asks for a new measurement in the same PR.
import type { Kind, Scope } from "../../src/index.ts";

export type Language = "pt" | "en";

export interface CorpusNote {
  /** Unique: what the questions name. */
  key: string;
  language: Language;
  /** `global` when absent. */
  scope?: Scope;
  kind: Kind;
  title: string;
  /** Only for sessions and events: the date in the file's name. */
  date?: string;
  body: string;
  entities?: string[];
  /** The owner's other names for the note, as Obsidian's `aliases` (#103). */
  aliases?: string[];
  /** When it stops being true, `YYYY-MM-DD`. */
  invalidAt?: string;
}

export const NOTES: readonly CorpusNote[] = [
  // Portuguese: people
  {
    key: "livia",
    language: "pt",
    kind: "person",
    title: "Lívia Reis",
    body: "Irmã mais velha do Tiago. Fisioterapeuta, mora em Coimbra com a filha, a Nina. Aniversário em 11 de fevereiro. Liga aos domingos.",
    entities: ["Lívia Reis", "Coimbra", "Nina Reis"],
  },
  {
    key: "nina",
    language: "pt",
    kind: "person",
    title: "Nina Reis",
    body: "Sobrinha e afilhada do Tiago, filha da Lívia. Tem 7 anos, faz aniversário em 19 de junho e é alérgica a amendoim. Coleciona conchas.",
    entities: ["Nina Reis", "Lívia Reis"],
  },
  {
    key: "dirce",
    language: "pt",
    kind: "person",
    title: "Dirce Reis",
    body: "Mãe do Tiago. Costureira aposentada, mora em Ouro Preto, no bairro Pilar. Tem diabetes e toma metformina depois do almoço.",
    entities: ["Dirce Reis", "Ouro Preto"],
  },
  {
    key: "otavio",
    language: "pt",
    kind: "person",
    title: "Otávio Brandão",
    body: "Sócio do Tiago na Oficina Maré. Cuida das vendas e dos contratos. Casado com a Renata. Torce pelo América Mineiro.",
    entities: ["Otávio Brandão", "Oficina Maré", "Renata Brandão"],
  },
  {
    key: "renata",
    language: "pt",
    kind: "person",
    title: "Renata Brandão",
    body: "Esposa do Otávio. Cardiologista no Hospital Santa Clara, atende às quartas. Não come frutos do mar.",
    entities: ["Renata Brandão", "Otávio Brandão", "Hospital Santa Clara"],
  },
  {
    key: "jair",
    language: "pt",
    kind: "person",
    title: "Jair Moura",
    body: "Vizinho do 301. Guarda a chave reserva do Tiago e recebe as encomendas quando ele viaja. Tem um papagaio chamado Pistache.",
    entities: ["Jair Moura", "Pistache"],
  },
  // Portuguese: places
  {
    key: "casa",
    language: "pt",
    kind: "place",
    title: "Apartamento da Rua das Acácias",
    body: "Desde setembro de 2026, o Tiago mora na Rua das Acácias, 88, no bairro Serra, em Belo Horizonte. O condomínio vence no dia 12.",
    entities: ["Rua das Acácias", "Serra", "Belo Horizonte"],
  },
  {
    key: "oficina",
    language: "pt",
    scope: "area/trabalho",
    kind: "place",
    title: "Sede da Oficina Maré",
    body: "A empresa fica num galpão na Rua do Ouro, 450. A porta abre com cartão, e a bicicleta pode ficar no pátio. A rede sem fio dos visitantes se chama mare-visita.",
    entities: ["Oficina Maré", "Rua do Ouro"],
  },
  {
    key: "chale",
    language: "pt",
    kind: "place",
    title: "Chalé em Lavras Novas",
    body: "Casa de campo da família, emprestada pela tia Célia. Tem lareira e quintal. O celular não pega lá; só no alto da igreja.",
    entities: ["Lavras Novas", "Célia Reis"],
  },
  // Portuguese: preferences
  {
    key: "cafe",
    language: "pt",
    kind: "preference",
    title: "Café",
    body: "O Tiago toma café coado na prensa, sem açúcar, e não toma depois das 15h.",
  },
  {
    key: "reunioes",
    language: "pt",
    kind: "preference",
    title: "Reuniões",
    body: "Prefere reuniões de 25 minutos, à tarde, com pauta escrita. Segunda de manhã fica livre para planejar a semana.",
  },
  {
    key: "voos",
    language: "pt",
    kind: "preference",
    title: "Viagens de avião",
    body: "Escolhe assento na janela, só leva mala de mão e evita voo com conexão.",
  },
  {
    key: "comida",
    language: "pt",
    kind: "preference",
    title: "Comida",
    body: "Desde agosto de 2026, o Tiago é vegetariano. O prato preferido é nhoque de abóbora. Não suporta coentro.",
  },
  // Portuguese: commitments
  {
    key: "vacina",
    language: "pt",
    kind: "commitment",
    title: "Vacina da Amora",
    body: "Levar a gata Amora à clínica Bigodes para o reforço da antirrábica até 20 de janeiro de 2027.",
    entities: ["Amora", "Bigodes"],
    invalidAt: "2027-01-21",
  },
  {
    key: "iptu",
    language: "pt",
    kind: "commitment",
    title: "Recurso do IPTU",
    body: "Entregar na prefeitura o recurso contra o valor do IPTU até 31 de julho de 2026.",
    entities: ["IPTU"],
    invalidAt: "2026-08-01",
  },
  {
    key: "relatorio",
    language: "pt",
    scope: "area/trabalho",
    kind: "commitment",
    title: "Relatório da Cooperativa Girassol",
    body: "Mandar o relatório de andamento para a Cooperativa Girassol na última sexta-feira de cada mês, com cópia para a Sônia Prates.",
    entities: ["Cooperativa Girassol", "Sônia Prates"],
  },
  // Portuguese: decisions
  {
    key: "carro",
    language: "pt",
    kind: "decision",
    title: "Venda do carro",
    body: "O Tiago vendeu o Fiesta em maio de 2026 e anda de bicicleta elétrica, porque a garagem custava mais que o carro.",
    entities: ["Fiesta"],
  },
  {
    key: "ferias",
    language: "pt",
    kind: "decision",
    title: "Férias de janeiro",
    body: "As férias de janeiro de 2027 serão em Coimbra, do dia 4 ao dia 18, na casa da Lívia. O plano antigo, de ir a Salvador, foi deixado de lado pelo preço das passagens.",
    entities: ["Coimbra", "Lívia Reis", "Salvador"],
  },
  // Portuguese: procedures
  {
    key: "nota-fiscal",
    language: "pt",
    scope: "area/trabalho",
    kind: "procedure",
    title: "Emitir nota fiscal",
    body: "Entrar no portal da prefeitura com o certificado da Oficina Maré, escolher o serviço 1.05, conferir a alíquota de 3% e enviar o PDF ao cliente no mesmo dia.",
    entities: ["nota fiscal", "Oficina Maré"],
  },
  {
    key: "antes-de-viajar",
    language: "pt",
    kind: "procedure",
    title: "Antes de viajar",
    body: "Fechar o registro de água, deixar ração para uma semana, avisar o Jair e pôr o termostato em 16 graus.",
    entities: ["Jair Moura"],
  },
  // Portuguese: an event, and conversations with facts that changed later
  {
    key: "cirurgia",
    language: "pt",
    kind: "event",
    title: "Cirurgia do joelho da Dirce",
    date: "2026-04-22",
    body: "A Dirce operou o joelho direito no Hospital São Lucas. Correu bem, e a Lívia ficou com ela por duas semanas.",
    entities: ["Dirce Reis", "Hospital São Lucas", "Lívia Reis"],
  },
  {
    key: "sessao-endereco",
    language: "pt",
    kind: "session",
    title: "Conversa sobre a entrega da estante",
    date: "2026-03-10",
    body: "O Tiago pediu para mandar a estante para a Rua Grão Mogol, 210, no bairro Carmo, onde ele mora. A entrega ficou para a terça.",
  },
  {
    key: "sessao-ferias",
    language: "pt",
    kind: "session",
    title: "Conversa sobre as férias de janeiro",
    date: "2026-05-14",
    body: "O Tiago quer passar as férias de janeiro em Salvador, numa pousada perto da praia. Falta ver o preço das passagens.",
  },
  {
    key: "sessao-churrasco",
    language: "pt",
    kind: "session",
    title: "Conversa sobre o churrasco da firma",
    date: "2026-06-02",
    body: "O Tiago disse que come de tudo e que adora picanha. O churrasco vai ser no galpão, com o Otávio na grelha.",
  },

  // Portuguese: notes found by the name the owner also calls them (#103)
  {
    key: "celia",
    language: "pt",
    kind: "person",
    title: "Célia Duarte",
    body: "Madrinha do Tiago. Professora de piano aposentada, com casa em Tiradentes. Faz doce de leite no Natal.",
    entities: ["Célia Duarte", "Tiradentes"],
    aliases: ["Celinha"],
  },
  {
    key: "chacara",
    language: "pt",
    kind: "place",
    title: "Chácara Boa Vista",
    body: "Chácara da família em Itabirito. O caseiro, seu Bento, abre a porteira e dá milho às galinhas nas férias.",
    entities: ["Chácara Boa Vista", "Itabirito"],
    aliases: ["Recanto"],
  },
  {
    key: "estoque",
    language: "pt",
    scope: "area/trabalho",
    kind: "decision",
    title: "Trocar a planilha de estoque da Oficina Maré pelo ERP Ventura",
    body: "Em março de 2026 o Tiago e o Otávio decidiram largar a planilha de estoque, porque as contagens erravam todo mês.",
    entities: ["Oficina Maré", "ERP Ventura"],
    aliases: ["Operação Tamarindo"],
  },

  // English: people
  {
    key: "grace",
    language: "en",
    kind: "person",
    title: "Grace Holloway",
    body: "Tiago's mentor since the course in Leeds. Retired civil engineer, lives in Bristol. Answers letters faster than email. Her birthday is 3 October.",
    entities: ["Grace Holloway", "Bristol", "Leeds"],
  },
  {
    key: "marcus",
    language: "en",
    kind: "person",
    title: "Marcus Webb",
    body: "Product manager at Northwind Labs until August 2026. Since then he runs research at Harbour Analytics. Prefers a short call to a long thread.",
    entities: ["Marcus Webb", "Harbour Analytics", "Northwind Labs"],
  },
  {
    key: "priya",
    language: "en",
    kind: "person",
    title: "Priya Nair",
    body: "Lead designer at Northwind Labs, in Dublin. Married to Colin. Works Monday to Thursday and is allergic to cats.",
    entities: ["Priya Nair", "Northwind Labs", "Dublin", "Colin Byrne"],
  },
  {
    key: "colin",
    language: "en",
    kind: "person",
    title: "Colin Byrne",
    body: "Priya's husband. Restores wooden boats in Howth and lent Tiago a set of chisels.",
    entities: ["Colin Byrne", "Priya Nair", "Howth"],
  },
  {
    key: "hannah",
    language: "en",
    kind: "person",
    title: "Hannah Osei",
    body: "Tiago's accountant for the foreign contracts. Wants every receipt in a single spreadsheet by the fifth of the month.",
    entities: ["Hannah Osei"],
  },
  {
    key: "felix",
    language: "en",
    kind: "person",
    title: "Felix Warren",
    body: "Running partner from the Tuesday group. Training for the Lisbon marathon. Has a beagle called Pepper.",
    entities: ["Felix Warren", "Pepper"],
  },
  // English: places
  {
    key: "dublin-office",
    language: "en",
    scope: "project/lighthouse",
    kind: "place",
    title: "Northwind Labs office in Dublin",
    body: "Third floor, 14 Mill Street. Visitors sign in with Moira at the front desk. The quiet room has to be booked a day ahead.",
    entities: ["Northwind Labs", "Dublin", "Moira Quinn"],
  },
  {
    key: "climbing-gym",
    language: "en",
    kind: "place",
    title: "Granite climbing gym",
    body: "Open until 22:00 on weekdays. Tiago keeps his shoes in locker 47, and the first Friday of the month is free for guests.",
    entities: ["Granite climbing gym"],
  },
  {
    key: "dublin-flat",
    language: "en",
    kind: "place",
    title: "Borrowed flat in Dublin",
    body: "Tiago sleeps at Colin's old flat on Thomas Street when he is in Dublin. The boiler needs ten minutes, and the spare key is under the blue pot.",
    entities: ["Dublin", "Colin Byrne", "Thomas Street"],
  },
  // English: preferences
  {
    key: "answers-style",
    language: "en",
    kind: "preference",
    title: "How Tiago likes answers",
    body: "Conclusion first, then at most three bullet points. No exclamation marks. Amounts in euros.",
  },
  {
    key: "focus-music",
    language: "en",
    kind: "preference",
    title: "Music for deep work",
    body: "Plays solo piano while writing, mostly Nils Frahm, and nothing with lyrics.",
    entities: ["Nils Frahm"],
  },
  {
    key: "hotels",
    language: "en",
    kind: "preference",
    title: "Hotels",
    body: "Asks for a high floor away from the lift, and would rather have a desk than a bathtub.",
  },
  {
    key: "keyboard",
    language: "en",
    kind: "preference",
    title: "Keyboard",
    body: "Types on a split keyboard with brown switches, after the wrist pain of 2025.",
  },
  // English: commitments
  {
    key: "lighthouse-demo",
    language: "en",
    scope: "project/lighthouse",
    kind: "commitment",
    title: "Lighthouse demo",
    body: "Show the Lighthouse prototype to the board of Northwind Labs on 9 December 2026 at 15:00, with the offline mode working.",
    entities: ["Lighthouse", "Northwind Labs"],
    invalidAt: "2026-12-10",
  },
  {
    key: "visa",
    language: "en",
    kind: "commitment",
    title: "Irish visa papers",
    body: "Hand in the visa papers at the consulate by 12 June 2026, with two photos and the letter from Northwind Labs.",
    entities: ["Northwind Labs"],
    invalidAt: "2026-06-13",
  },
  {
    key: "book-return",
    language: "en",
    kind: "commitment",
    title: "Return the bridge book",
    body: "Give Grace back her copy of The Bridge Builders before the end of February 2027.",
    entities: ["Grace Holloway", "The Bridge Builders"],
    invalidAt: "2027-03-01",
  },
  // English: decisions
  {
    key: "database",
    language: "en",
    scope: "project/lighthouse",
    kind: "decision",
    title: "Database for Lighthouse",
    body: "Lighthouse stores its data in SQLite on the device and syncs at night. Postgres was dropped because field crews lose signal for hours.",
    entities: ["Lighthouse", "SQLite", "Postgres"],
  },
  {
    key: "bank",
    language: "en",
    kind: "decision",
    title: "Account for euro payments",
    body: "Invoices in euros go to the Meridian account since July 2026. The old one at Castle Bank charged for every transfer.",
    entities: ["Meridian", "Castle Bank"],
  },
  // English: procedures
  {
    key: "release-steps",
    language: "en",
    scope: "project/lighthouse",
    kind: "procedure",
    title: "Shipping a Lighthouse build",
    body: "Freeze the branch on Wednesday, run the field checklist with two tablets, ask Priya to sign off the screens, then publish on Thursday morning.",
    entities: ["Lighthouse", "Priya Nair"],
  },
  {
    key: "expenses",
    language: "en",
    kind: "procedure",
    title: "Claiming travel expenses",
    body: "Photograph each receipt the same day, fill in the Northwind form, and send it to Moira with the trip code.",
    entities: ["Northwind Labs", "Moira Quinn"],
  },
  // English: an event, and conversations with facts that changed later
  {
    key: "workshop",
    language: "en",
    kind: "event",
    title: "Bookbinding workshop",
    date: "2026-09-19",
    body: "Tiago spent the Saturday at a bookbinding workshop in Cork with Colin. He made two notebooks and gave one to Grace.",
    entities: ["Cork", "Colin Byrne", "Grace Holloway"],
  },
  {
    key: "session-marcus",
    language: "en",
    kind: "session",
    title: "Chat about the roadmap with Marcus",
    date: "2026-05-20",
    body: "Marcus Webb manages the product at Northwind Labs and wants the roadmap in one page. Tiago sends it on Friday.",
  },
  {
    key: "session-bank",
    language: "en",
    kind: "session",
    title: "Chat about invoices in euros",
    date: "2026-04-07",
    body: "Tiago said the invoices in euros go to Castle Bank, and asked to add the account number to the template.",
  },
  {
    key: "session-database",
    language: "en",
    scope: "project/lighthouse",
    kind: "session",
    title: "Chat about where Lighthouse keeps its data",
    date: "2026-03-03",
    body: "The first idea was to keep the Lighthouse data in Postgres, on a server in Dublin. Priya asked what happens without signal.",
  },
  // English: notes found by the name the owner also calls them (#103)
  {
    key: "moira",
    language: "en",
    kind: "person",
    title: "Moira Lennox",
    body: "Tiago's godmother. Retired piano teacher with a cottage in Bath. Bakes a lemon cake every Christmas.",
    entities: ["Moira Lennox", "Bath"],
    aliases: ["Nan"],
  },
  {
    key: "farm",
    language: "en",
    kind: "place",
    title: "Hollow Farm",
    body: "Family farm near Totnes. Caretaker Mr Pike opens its gate and feeds hens during holidays.",
    entities: ["Hollow Farm", "Totnes"],
    aliases: ["The Burrow"],
  },
  {
    key: "kestrel",
    language: "en",
    kind: "decision",
    title: "Move Lighthouse builds from Jenkins to GitHub Actions",
    body: "In May 2026 Tiago moved Lighthouse's builds off an old Jenkins box, because that box failed every second week.",
    entities: ["Lighthouse", "GitHub Actions"],
    aliases: ["Project Kestrel"],
  },
];
