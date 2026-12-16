#!/usr/bin/env node
// The prumo's ratchet: the docs/designs/catraca.md of guedesdiogo/prumo. Copy it to
// .github/scripts/catraca.mjs, with .github/scripts/regua.mjs, the .github/catraca/ folder (the two
// pinned dependencies) and the ruler in .prumo/qualidade/. It runs on Node 22. Only the modes that read code
// or config import the dependencies, and so the cobertura mode runs without npm ci.
//
//   node .github/scripts/catraca.mjs pr         the PR: the ruler of the base tip (HEAD^1) and what the head
//                                                adds
//   node .github/scripts/catraca.mjs main       the push to main: only reports the expired exception and the one
//                                                that expires in 14 days, and does not fail
//   node .github/scripts/catraca.mjs sessao     the same count on the agent's machine, before the push
//   node .github/scripts/catraca.mjs cobertura  the reports of the RELATORIOS folder against the floor
//
// The env: GITHUB_STEP_SUMMARY, when it exists, receives the summary; GITHUB_EVENT_NAME push makes
// cobertura only report; RELATORIOS is the folder with one subfolder per artifact. The exit code is 0 with no
// occurrence at erro; 1 with an occurrence at erro, an invalid ruler or a file the parser does not
// read; 2 with an unknown mode.
//
// Go: when the PR touches a .go file, the ratchet runs the helper in ../catraca/go/ with go run and
// GOTOOLCHAIN=local, and the go/parser that reads the code is the one of the installed Go.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  CAMPOS_DO_PISO, METRICAS_DE_FUNCAO, PASTA, SEPARADOR, compararRegua, diasEntre, globRegex, lerExcecao, lerRegua, linhasDeExcecao, modoDe,
} from './regua.mjs'

export const VEREDITO = 'the green here is the ratchet verdict; the session one is not'
const MODOS_DA_LINHA = ['pr', 'main', 'sessao', 'cobertura']
const DIFF = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-M', '--unified=0']
const AVISO_DE_VENCIMENTO = 14
// The CI-03 target for new code: the package without a floor measures against it (section 8).
export const META = { lines: 90, statements: 90, functions: 90, branches: 85 }

// The dependencies live in ../catraca/, the project's .github/catraca/.
const dependencias = () => createRequire(new URL('../catraca/package.json', import.meta.url))
let parser
export async function carregarParser() {
  parser ??= await import(pathToFileURL(dependencias().resolve('oxc-parser')).href)
  return parser
}
let jsonc
export async function carregarJsonc() {
  jsonc ??= dependencias()('jsonc-parser')
  return jsonc
}

class ErroDeLeitura extends Error {}

const objeto = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
const iguais = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const extensao = (caminho) => {
  const nome = caminho.split('/').pop()
  const ponto = nome.lastIndexOf('.')
  return ponto > 0 ? nome.slice(ponto).toLowerCase() : ''
}
const linhasDe = (texto) => {
  const l = texto.split('\n')
  if (l.at(-1) === '') l.pop()
  return l
}
const primeiraLinha = (texto) => texto.split('\n', 1)[0]
const porLugar = (x, y) => (x.arquivo < y.arquivo ? -1 : x.arquivo > y.arquivo ? 1 : 0) || (x.linha ?? 0) - (y.linha ?? 0)
const ordem = (x, y) => porLugar(x, y) || (x.metrica < y.metrica ? -1 : x.metrica > y.metrica ? 1 : 0) || (x.trecho < y.trecho ? -1 : x.trecho > y.trecho ? 1 : 0)

// The language of a file (Termos): by the extension, and by the #! in a file without an extension.
const TSJS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
export function linguagem(caminho, primeira = '') {
  const ext = extensao(caminho)
  if (TSJS.has(ext)) return 'tsjs'
  if (ext === '.go') return 'go'
  if (ext === '.py') return 'python'
  if (ext === '.sh' || ext === '.bash') return 'bash'
  if (ext === '' && /^#!.*\b(?:ba)?sh\b/.test(primeira)) return 'bash'
  return 'texto'
}

// The normalized line (Termos), with each · replaced by - (section 10).
export function normalizar(texto, lingua) {
  let t = texto.trim().replace(/\s+/g, ' ')
  if (lingua === 'tsjs') t = t.replace(/^export (?:default )?/, '')
  return t.replaceAll(SEPARADOR, ' - ')
}

// The directives of each list in section 3, ignoring case. The end of a Biome range silences nothing.
const SUPRESSOES = {
  tsjs: [/biome-ignore(?!-end)/i, /eslint-disable/i, /oxlint-disable/i, /@ts-ignore/i, /@ts-expect-error/i, /@ts-nocheck/i, /istanbul\s+ignore/i, /c8\s+ignore/i, /v8\s+ignore/i],
  // No Go, a linha do comentário com o //, porque o golangci-lint só aceita o //nolint sem espaço.
  go: [/\/\/nolint\b/i, /\/\/lint:ignore\b/i, /#nosec\b/i],
  bash: [/#\s*shellcheck\s+disable=/i],
  todos: [/nosemgrep/i, /gitleaks:allow/i, /zizmor:\s*ignore/i, /nosonar/i],
}
export const supressoesNaLinha = (texto, lingua) => [...(SUPRESSOES[lingua] ?? []), ...SUPRESSOES.todos].some((re) => re.test(texto))

// The suppression in the line text, in Bash and in text.
export const supressoesDoTexto = (texto, lingua) =>
  linhasDe(texto).flatMap((l, i) => (supressoesNaLinha(l, lingua) ? [{ metrica: 'supressao', linha: i + 1, trecho: normalizar(l, lingua) }] : []))

const LANG = { '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx' }
const TIPO_DE_FONTE = { '.mjs': 'module', '.mts': 'module', '.cjs': 'commonjs', '.cts': 'commonjs' }
const DECLARA = new Set(['it', 'test', 'xit', 'xtest'])
const SUITE = new Set(['it', 'test', 'describe', 'suite'])
const PULA_PELO_NOME = new Set(['xit', 'xtest', 'xdescribe'])
const PULA = new Set(['skip', 'todo', 'only', 'skipIf', 'runIf', 'fails'])
const OPCOES_QUE_PULAM = new Set(['skip', 'todo', 'only'])
const MEMBROS_DA_DECLARACAO = new Set(['each', 'for', 'skip', 'only', 'todo', 'skipIf', 'runIf', 'fails', 'concurrent', 'sequential'])

// The chain of a callee: the root and the members, like it.skip.each or test.each(t).
function cadeiaDe(no) {
  const membros = []
  for (let n = no; n;) {
    if (n.type === 'Identifier') return { raiz: n.name, no: n, membros: membros.reverse() }
    if (n.type === 'MemberExpression' && !n.computed && n.property?.type === 'Identifier') {
      membros.push({ nome: n.property.name, no: n.property })
      n = n.object
    } else if (n.type === 'CallExpression') n = n.callee
    else if (n.type === 'TaggedTemplateExpression') n = n.tag
    else return null
  }
  return null
}

function percorrer(no, visitar) {
  if (Array.isArray(no)) {
    for (const n of no) percorrer(n, visitar)
    return
  }
  if (!no || typeof no !== 'object') return
  if (typeof no.type === 'string') visitar(no)
  for (const v of Object.values(no)) if (v && typeof v === 'object') percorrer(v, visitar)
}

function inicioDasLinhas(texto) {
  const inicios = [0]
  for (let i = texto.indexOf('\n'); i >= 0; i = texto.indexOf('\n', i + 1)) inicios.push(i + 1)
  return inicios
}
function linhaDoOffset(inicios, pos) {
  let lo = 0
  let hi = inicios.length - 1
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1
    if (inicios[m] <= pos) lo = m
    else hi = m - 1
  }
  return lo + 1
}

// The lines with some character outside comments and whitespace: the function size (section 6).
function linhasComCodigo(texto, intervalos) {
  const emComentario = new Uint8Array(texto.length)
  for (const [inicio, fim] of intervalos) emComentario.fill(1, inicio, fim)
  const codigo = new Set()
  let linha = 1
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i]
    if (c === '\n') linha++
    else if (!emComentario[i] && !/\s/.test(c)) codigo.add(linha)
  }
  return codigo
}

// The TS and JS functions (section 6): the qualified name, the start line, McCabe, the size and the
// parameters. A branch of an inner function counts only in the inner one; the lines, also in the outer one.
const FUNCOES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
const DESVIOS = new Set(['IfStatement', 'ConditionalExpression', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'CatchClause'])
const EMBRULHOS = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'])
const CHAVES_COM_NOME = new Set(['Property', 'MethodDefinition', 'PropertyDefinition', 'TSAbstractMethodDefinition', 'TSAbstractPropertyDefinition'])
function nomeDaChave(no) {
  const k = no.key
  if (k?.type === 'Literal' && (typeof k.value === 'string' || typeof k.value === 'number')) return String(k.value)
  if (!no.computed && (k?.type === 'Identifier' || k?.type === 'PrivateIdentifier')) return k.name
  return null
}
// The name the parent gives the child at the key: the variable, the property key, the assignment target and
// the default of export default.
function dicaDoNome(pai, chave) {
  if (pai.type === 'VariableDeclarator' && chave === 'init') return pai.id?.type === 'Identifier' ? pai.id.name : null
  if (CHAVES_COM_NOME.has(pai.type) && chave === 'value') return nomeDaChave(pai)
  if (pai.type === 'AssignmentExpression' && chave === 'right') {
    if (pai.left.type === 'Identifier') return pai.left.name
    if (pai.left.type === 'MemberExpression') return nomeDaChave({ key: pai.left.property, computed: pai.left.computed })
  }
  if (pai.type === 'ExportDefaultDeclaration' && chave === 'declaration') return 'default'
  return null
}
function funcoesDoTs(programa, inicios, codigo) {
  const funcoes = []
  const abertas = []
  const contexto = []
  const qualificar = (proprio) => (contexto.length ? `${contexto.at(-1)}.${proprio}` : proprio)
  // The parenthesis, as, satisfies and ! around the function pass it the name they received.
  const filhos = (no, dica = null) => {
    for (const [chave, v] of Object.entries(no)) {
      if (v && typeof v === 'object') visitar(v, EMBRULHOS.has(no.type) && chave === 'expression' ? dica : dicaDoNome(no, chave))
    }
  }
  const visitar = (no, dica) => {
    if (Array.isArray(no)) {
      // The hole of an array or of a destructuring comes as null.
      for (const n of no) if (n) visitar(n, null)
      return
    }
    if (typeof no.type !== 'string') return filhos(no)
    if (EMBRULHOS.has(no.type)) return filhos(no, dica)
    if (FUNCOES.has(no.type)) {
      const nome = qualificar(no.id?.name ?? dica ?? '(anônima)')
      const inicio = linhaDoOffset(inicios, no.start)
      const fim = linhaDoOffset(inicios, Math.max(no.start, no.end - 1))
      let nloc = 0
      for (let l = inicio; l <= fim; l++) if (codigo.has(l)) nloc++
      // The TS this is a type, and not a parameter.
      const params = no.params.filter((p) => !(p.type === 'Identifier' && p.name === 'this')).length
      const f = { nome, linha: inicio, ccn: 1, nloc, params }
      funcoes.push(f)
      abertas.push(f)
      contexto.push(nome)
      filhos(no)
      abertas.pop()
      contexto.pop()
      return
    }
    const aberta = abertas.at(-1)
    if (aberta && (DESVIOS.has(no.type) || (no.type === 'SwitchCase' && no.test) || no.type === 'LogicalExpression')) aberta.ccn++
    if (no.type === 'ClassDeclaration' || no.type === 'ClassExpression') {
      contexto.push(qualificar(no.id?.name ?? dica ?? '(anônima)'))
      filhos(no)
      contexto.pop()
      return
    }
    filhos(no)
  }
  visitar(programa, null)
  return funcoes
}

// What the TS says about a comment's doc: the JSDoc right before an export, before the decorator that comes before
// the export (`@Dec() export class`), or before a member of an exported class, interface or enum
// (class d, section 5). The one in a method body is not doc.
const DECLARACOES_COM_MEMBROS = new Set(['ClassDeclaration', 'ClassExpression', 'TSInterfaceDeclaration', 'TSEnumDeclaration'])
function docDeExportTs(texto, comentarios, programa) {
  const fimPeloInicio = new Map(comentarios.map((c) => [c.start, c.end]))
  const exports = programa.body.filter((s) => s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration')
  const exportadas = exports
    .filter((s) => DECLARACOES_COM_MEMBROS.has(s.declaration?.type))
    .flatMap((s) => s.declaration.body.body ?? s.declaration.body.members)
  const membros = new Set(exportadas.map((m) => m.start))
  const decoradoresAntes = new Set(exports.map((s) => s.declaration?.decorators?.[0]?.start).filter((i, k) => i !== undefined && i < exports[k].start))
  return (c) => {
    if (c.type !== 'Block' || !c.value.startsWith('*') || c.value === '*') return false
    let p = c.end
    for (;;) {
      while (p < texto.length && /\s/.test(texto[p])) p++
      if (!fimPeloInicio.has(p)) break
      p = fimPeloInicio.get(p)
    }
    if (texto.startsWith('export', p) && !/[\w$]/.test(texto[p + 6] ?? '')) return true
    return membros.has(p) || decoradoresAntes.has(p)
  }
}

// The TS and JS line occurrences (the suppression in comments, any, the empty catch and the skipped
// test), the number of test declarations, the comments and the functions. A file the parser does not
// read comes back with the error.
export function ocorrenciasTs(arquivo, texto, parseSync) {
  const ext = extensao(arquivo)
  const lang = /\.d\.[mc]?ts$/.test(arquivo) ? 'dts' : LANG[ext] ?? 'jsx'
  const r = parseSync(arquivo, texto, { lang, sourceType: TIPO_DE_FONTE[ext] ?? 'unambiguous' })
  if (r.errors.length) return { erro: r.errors[0].message, ocorrencias: [], declaracoes: 0, comentarios: [], funcoes: [] }
  const inicios = inicioDasLinhas(texto)
  const linhas = texto.split('\n')
  const ocorrencias = []
  const na = (metrica, linha) => ocorrencias.push({ metrica, linha, trecho: normalizar(linhas[linha - 1] ?? '', 'tsjs') })
  for (const c of r.comments) {
    const inicio = linhaDoOffset(inicios, c.start)
    c.value.split('\n').forEach((parte, i) => {
      if (supressoesNaLinha(parte, 'tsjs')) na('supressao', inicio + i)
    })
  }
  let declaracoes = 0
  // A call that is the callee of another, like the it.each(t) of it.each(t)('x', f), counts only in the outer one.
  const internas = new Set()
  percorrer(r.program, (n) => {
    if (n.type === 'TSAnyKeyword') na('any', linhaDoOffset(inicios, n.start))
    else if (n.type === 'CatchClause' && n.body.body.length === 0) na('catch-vazio', linhaDoOffset(inicios, n.start))
    else if (n.type === 'CallExpression') {
      if (n.callee.type === 'CallExpression') internas.add(n.callee)
      if (internas.has(n)) return
      const cadeia = cadeiaDe(n.callee)
      if (!cadeia) return
      if (PULA_PELO_NOME.has(cadeia.raiz)) na('teste-pulado', linhaDoOffset(inicios, cadeia.no.start))
      else if (SUITE.has(cadeia.raiz)) {
        const membro = cadeia.membros.find((m) => PULA.has(m.nome))
        if (membro) na('teste-pulado', linhaDoOffset(inicios, membro.no.start))
      }
      if (SUITE.has(cadeia.raiz) || PULA_PELO_NOME.has(cadeia.raiz)) {
        for (const arg of n.arguments) {
          if (arg.type !== 'ObjectExpression') continue
          for (const p of arg.properties) {
            const nome = p.type === 'Property' ? (p.key.type === 'Identifier' ? p.key.name : p.key.value) : null
            if (OPCOES_QUE_PULAM.has(nome)) na('teste-pulado', linhaDoOffset(inicios, p.start))
          }
        }
      }
      if (DECLARA.has(cadeia.raiz) && cadeia.membros.every((m) => MEMBROS_DA_DECLARACAO.has(m.nome))) declaracoes++
    }
  })
  const primeira = r.program.body[0]?.start ?? texto.length
  const doc = docDeExportTs(texto, r.comments, r.program)
  const comentarios = r.comments.map((c) => {
    const inicio = linhaDoOffset(inicios, c.start)
    return {
      inicio,
      fim: linhaDoOffset(inicios, Math.max(c.start, c.end - 1)),
      texto: texto.slice(c.start, c.end),
      sozinho: texto.slice(inicios[inicio - 1], c.start).trim() === '',
      antesDaPrimeira: c.end <= primeira,
      docDeExport: doc(c),
    }
  })
  const funcoes = funcoesDoTs(r.program, inicios, linhasComCodigo(texto, r.comments.map((c) => [c.start, c.end])))
  return { erro: null, ocorrencias, declaracoes, comentarios, funcoes }
}

// The Go helper (section 14): go run in its folder, with the absolute paths. Returns the JSON from the
// path to the error, the comments, the functions, the test declarations and the skipped ones.
const AJUDANTE_GO = fileURLToPath(new URL('../catraca/go/', import.meta.url))
export function ajudanteGo(caminhos) {
  if (!caminhos.length) return {}
  let saida
  try {
    saida = execFileSync('go', ['run', '.', ...caminhos], {
      cwd: AJUDANTE_GO, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GOTOOLCHAIN: 'local', GOWORK: 'off' },
    })
  } catch (e) {
    const porque = e.code === 'ENOENT' ? 'go is not on the PATH, and the PR touches a .go file' : String(e.stderr || e.message).trim()
    throw new ErroDeLeitura(`the Go helper failed: ${porque}`)
  }
  return JSON.parse(saida)
}

// What the helper read from a .go file, in the shape of ocorrenciasTs: the suppression in comments, t.Skip*,
// the declarations, the comments and the functions. The doc of an exported name only counts outside internal/ and
// package main, and the first statement is the package clause.
export function ocorrenciasGo(arquivo, texto, lido) {
  if (lido.erro) return { erro: lido.erro, ocorrencias: [], declaracoes: 0, comentarios: [], funcoes: [] }
  const linhas = texto.split('\n')
  const ocorrencias = []
  const na = (metrica, linha) => ocorrencias.push({ metrica, linha, trecho: normalizar(linhas[linha - 1] ?? '', 'go') })
  for (const c of lido.comentarios) {
    c.texto.split('\n').forEach((parte, i) => {
      if (supressoesNaLinha(parte, 'go')) na('supressao', c.inicio + i)
    })
  }
  for (const l of lido.pulados) na('teste-pulado', l)
  const dentroDeUmComentario = (l) => lido.comentarios.some((c) => c.inicio < l && l <= c.fim)
  const i = linhas.findIndex((l, n) => /^\s*package\s/.test(l) && !dentroDeUmComentario(n + 1))
  const linhaDoPacote = i < 0 ? Infinity : i + 1
  const pacote = i < 0 ? null : /^\s*package\s+(\w+)/.exec(linhas[i])?.[1]
  const publico = pacote !== 'main' && !arquivo.split('/').slice(0, -1).includes('internal')
  const comentarios = lido.comentarios.map((c) => ({
    inicio: c.inicio, fim: c.fim, texto: c.texto, sozinho: c.sozinho, antesDaPrimeira: c.fim < linhaDoPacote, docDeExport: c.antesDeExportado && publico,
  }))
  return { erro: null, ocorrencias, declaracoes: lido.declaracoesTeste, comentarios, funcoes: lido.funcoes }
}

// The comment block (Termos): /* */, or line comments on consecutive lines, each one
// alone on its line. A comment at the end of a code line is a block of its own. Each part is the
// text of the comment on one line, with the markers.
export function blocosDeComentario(comentarios) {
  const grupos = []
  for (const c of comentarios) {
    const deLinha = c.texto.startsWith('//')
    const ultimo = grupos.at(-1)
    if (ultimo && deLinha && c.sozinho && ultimo.deLinha && ultimo.sozinho && c.inicio === ultimo.fim + 1) {
      ultimo.fim = c.fim
      ultimo.comentarios.push(c)
    } else grupos.push({ inicio: c.inicio, fim: c.fim, deLinha, sozinho: c.sozinho, comentarios: [c] })
  }
  return grupos.map(({ inicio, fim, comentarios: cs }) => ({
    inicio, fim,
    partes: cs.flatMap((c) => c.texto.split('\n').map((texto, i) => ({ linha: c.inicio + i, texto }))),
    antesDaPrimeira: cs.at(-1).antesDaPrimeira,
    docDeExport: cs.at(-1).docDeExport,
  }))
}

// The block line without the markers: the //, the /*, the */ and the leading *.
const semMarcadores = (t) => t.trim().replace(/^(?:\/\/+|\/\*+|\*+(?!\/))/, '').replace(/\*+\/$/, '').trim()
const ehConteudo = (t) => /[\p{L}\p{N}]/u.test(semMarcadores(t))
// The content lines (Termos): the ones that, without the markers, have a letter or a digit.
export const linhasDeConteudo = (bloco) => bloco.partes.filter((p) => ehConteudo(p.texto)).map((p) => p.linha)

// The comment classes (section 5), in a single place for TS and Go. Each class that does not count is
// recognized by its syntax alone, and the first one that matches applies.
const LICENCA = /spdx-license-identifier|copyright|license|licença/i
const PRAGMAS = {
  tsjs: [/^@jsx\b/, /^@jsxImportSource\b/, /^@jsxRuntime\b/, /^@vitest-environment\b/, /^@ts-check\b/, /^eslint-env\b/, /^[#@]__PURE__/, /^#__NO_SIDE_EFFECTS__/, /^webpackChunkName\b/, /^@vite-ignore\b/],
  go: [],
}
const PRAGMAS_COM_MARCADOR = { tsjs: [/^\/\/\/\s*<reference\b/], go: [/^\/\/go:/, /^\/\/ \+build\b/] }
const REFERENCIA = String.raw`(?:#\d+|[\w.-]+\/[\w.-]+#\d+|ADR-\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+|docs\/[^\s,;]+\.md)`
const SO_REFERENCIA = new RegExp(String.raw`^(?:(?:[Vv]er|[Ss]ee|[Cc]f\.|[Rr]efs)\s+)?${REFERENCIA}(?:[\s,;]+${REFERENCIA})*$`)
const URL_NO_TEXTO = /https?:\/\/([^\s/?#'"`<>()[\]{},;]+)([^\s'"`<>)\]]*)/gi

// The outside URL (class f): the host is not equal to that of any hostsProprios item, nor, in an item with
// the start of a path, does the URL path start with that path plus a /.
export function temUrlDeFora(texto, hostsProprios) {
  for (const m of texto.matchAll(URL_NO_TEXTO)) {
    const host = m[1].replace(/^[^@]*@/, '').replace(/:\d+$/, '').toLowerCase()
    const caminho = m[2].replace(/^\//, '').toLowerCase()
    const propria = hostsProprios.some((item) => {
      const [h, ...resto] = item.toLowerCase().split('/')
      return h === host && (resto.length === 0 || caminho.startsWith(`${resto.join('/')}/`))
    })
    if (!propria) return true
  }
  return false
}

export function classeDoBloco(bloco, { lingua, apiPublica = false, hostsProprios = [] }) {
  const texto = bloco.partes.map((p) => semMarcadores(p.texto)).filter(Boolean).join(' ').replace(/\s+/g, ' ')
  const cru = bloco.partes[0]?.texto.trim() ?? ''
  const comeca = (re, s) => re.exec(s)?.index === 0
  if (bloco.antesDaPrimeira && LICENCA.test(texto)) return 'a'
  if ([...(SUPRESSOES[lingua] ?? []), ...SUPRESSOES.todos].some((re) => comeca(re, texto) || comeca(re, cru))) return 'b'
  if ((PRAGMAS[lingua] ?? []).some((re) => re.test(texto)) || (PRAGMAS_COM_MARCADOR[lingua] ?? []).some((re) => re.test(cru))) return 'c'
  if (bloco.docDeExport && (lingua === 'go' || apiPublica)) return 'd'
  if (SO_REFERENCIA.test(texto)) return 'e'
  if (temUrlDeFora(texto, hostsProprios)) return 'f'
  return 'g'
}

// The functions above the limit (section 6): the pair is by name, in a multiset over the touched
// files, and the values of the same name match from largest to smallest. The occurrence is the head function
// above the limit, new when it has no pair or the pair is within the limit.
const MEDIDA = { 'funcao-complexidade': 'ccn', 'funcao-tamanho': 'nloc', 'funcao-parametros': 'params' }
export function casarFuncoes(base, head, limites) {
  const ocorrencias = []
  for (const [metrica, limite] of Object.entries(limites)) {
    const k = MEDIDA[metrica]
    const porNome = new Map()
    const doNome = (nome) => porNome.get(nome) ?? porNome.set(nome, { b: [], h: [] }).get(nome)
    for (const f of base) doNome(f.nome).b.push(f[k])
    for (const f of head) doNome(f.nome).h.push(f)
    for (const { b, h } of porNome.values()) {
      b.sort((x, y) => y - x)
      h.sort((x, y) => y[k] - x[k] || porLugar(x, y))
      h.forEach((f, i) => {
        if (f[k] > limite) ocorrencias.push({ metrica, arquivo: f.arquivo, linha: f.linha, trecho: f.nome, nova: i >= b.length || b[i] <= limite })
      })
    }
  }
  return ocorrencias.sort(ordem)
}

// A git path in quotes, with the C escapes and the bytes in octal.
function semAspas(s) {
  if (!s.startsWith('"') || !s.endsWith('"')) return s
  const bytes = []
  const simples = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  const corpo = s.slice(1, -1)
  for (let i = 0; i < corpo.length; i++) {
    const c = corpo[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c))
      continue
    }
    const d = corpo[++i]
    if (/[0-7]/.test(d)) {
      bytes.push(parseInt(corpo.slice(i, i + 3), 8))
      i += 2
    } else bytes.push(simples[d] ?? d.charCodeAt(0))
  }
  return Buffer.from(bytes).toString('utf8')
}

// The paths of «diff --git a/X b/Y», when the diff does not bring the ---, the +++ or the rename.
function caminhosDoCabecalho(s) {
  if (s.startsWith('"')) {
    let i = 1
    while (i < s.length && !(s[i] === '"' && s[i - 1] !== '\\')) i++
    const a = semAspas(s.slice(0, i + 1))
    const b = semAspas(s.slice(i + 2))
    return [a.replace(/^a\//, ''), b.replace(/^b\//, '')]
  }
  const meio = (s.length - 5) / 2
  if (Number.isInteger(meio) && s.slice(2, 2 + meio) === s.slice(5 + meio)) return [s.slice(2, 2 + meio), s.slice(5 + meio)]
  const i = s.indexOf(' b/')
  return [s.slice(2, i), semAspas(s.slice(i + 1)).replace(/^b\//, '')]
}

// The git diff with --unified=0 and -M: per file, the added lines (with the line on the head)
// and the removed ones (with the line on the base).
export function diffDoPr(texto) {
  const arquivos = []
  const linhas = texto.split('\n')
  let f = null
  let i = 0
  while (i < linhas.length) {
    const l = linhas[i]
    if (l.startsWith('diff --git ')) {
      const [a, b] = caminhosDoCabecalho(l.slice(11))
      f = { anterior: a, arquivo: b, status: 'M', binario: false, acrescentadas: [], removidas: [] }
      arquivos.push(f)
      i++
      continue
    }
    const h = f && /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l)
    if (h) {
      let nb = Number(h[1])
      let cb = h[2] === undefined ? 1 : Number(h[2])
      let nh = Number(h[3])
      let ch = h[4] === undefined ? 1 : Number(h[4])
      i++
      while ((cb > 0 || ch > 0) && i < linhas.length) {
        const x = linhas[i]
        if (x.startsWith('-') && cb > 0) {
          f.removidas.push({ linha: nb++, texto: x.slice(1) })
          cb--
        } else if (x.startsWith('+') && ch > 0) {
          f.acrescentadas.push({ linha: nh++, texto: x.slice(1) })
          ch--
        } else if (!x.startsWith('\\')) break
        i++
      }
      continue
    }
    if (f) {
      if (l.startsWith('new file mode')) {
        f.status = 'A'
        f.anterior = null
      } else if (l.startsWith('deleted file mode')) {
        f.status = 'D'
        f.arquivo = null
      } else if (l.startsWith('rename from ')) {
        f.status = 'R'
        f.anterior = semAspas(l.slice(12))
      } else if (l.startsWith('rename to ')) f.arquivo = semAspas(l.slice(10))
      else if (l.startsWith('--- ')) f.anterior = l === '--- /dev/null' ? null : semAspas(l.slice(4)).replace(/^a\//, '')
      else if (l.startsWith('+++ ')) f.arquivo = l === '+++ /dev/null' ? null : semAspas(l.slice(4)).replace(/^b\//, '')
      else if (l.startsWith('Binary files ')) f.binario = true
    }
    i++
  }
  return arquivos
}

// The moved code (section 4): each removed line that counted pays for an added line of the same metric with the
// same text, in the order of path and line.
export function casarMovidas(acrescentadas, removidas) {
  const chave = (o) => `${o.metrica}\0${o.trecho}`
  const sobra = new Map()
  for (const r of removidas) sobra.set(chave(r), (sobra.get(chave(r)) ?? 0) + 1)
  const novas = []
  const movidas = []
  for (const a of [...acrescentadas].sort(porLugar)) {
    const n = sobra.get(chave(a)) ?? 0
    if (n > 0) {
      sobra.set(chave(a), n - 1)
      movidas.push(a)
    } else novas.push(a)
  }
  return { novas, movidas }
}

// The test declarations (section 7): base and head map the file to the number. The loss of a file
// with the testes exception goes back to the total; with a negative total, each file that loses without an exception is
// an occurrence, with the head number in the trecho.
export function saldoDeTestes(base, head, excecoes) {
  let total = 0
  const perdem = []
  for (const arquivo of [...new Set([...Object.keys(base), ...Object.keys(head)])].sort()) {
    const noHead = head[arquivo] ?? 0
    const saldo = noHead - (base[arquivo] ?? 0)
    total += saldo
    if (saldo >= 0) continue
    if (excecoes.some((e) => e.regra === 'testes' && e.arquivo === arquivo && noHead >= Number(e.trecho))) total -= saldo
    else perdem.push({ metrica: 'testes', arquivo, linha: null, trecho: String(noHead) })
  }
  return total < 0 ? perdem : []
}

// The exception (section 10): a valid one covers the occurrence; a new one counts; an old one only counts when an
// expired exception covers it, in a touched file, in the line, block and function metrics.
const VOLTA_A_CONTAR = new Set(['supressao', 'any', 'catch-vazio', 'teste-pulado', 'comentario', 'funcao-complexidade', 'funcao-tamanho', 'funcao-parametros'])
const cobre = (e, o) => e.regra === o.metrica && e.arquivo === o.arquivo && e.trecho === o.trecho
export function aplicarExcecoes(ocorrencias, excecoes, hoje, tocados) {
  const validas = excecoes.filter((e) => e.validade >= hoje)
  const vencidas = excecoes.filter((e) => e.validade < hoje)
  return ocorrencias.filter((o) => {
    if (validas.some((e) => cobre(e, o))) return false
    if (o.nova) return true
    return VOLTA_A_CONTAR.has(o.metrica) && tocados.has(o.arquivo) && vencidas.some((e) => cobre(e, o))
  })
}

// The transparent config (section 9).
const RIGOR = ['strict', 'noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply', 'strictPropertyInitialization',
  'noImplicitThis', 'alwaysStrict', 'useUnknownInCatchVariables', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'noImplicitReturns',
  'noFallthroughCasesInSwitch', 'noUnusedLocals', 'noUnusedParameters', 'noImplicitOverride', 'noPropertyAccessFromIndexSignature', 'noUncheckedSideEffectImports']
const RIGOR_AO_CONTRARIO = ['allowUnreachableCode', 'allowUnusedLabels', 'skipLibCheck']
const SEVERIDADE = { off: 0, allow: 0, info: 1, warn: 2, error: 3, deny: 3, on: 3 }
const SEVERIDADE_EM_NUMERO = ['off', 'warn', 'error']

function ferramenta(caminho) {
  const nome = caminho.split('/').pop()
  if (/^tsconfig.*\.json$/.test(nome)) return 'tsconfig'
  if (nome === 'biome.json' || nome === 'biome.jsonc') return 'biome'
  if (/^\.oxlintrc.*\.json$/.test(nome)) return 'oxlint'
  return null
}

const formatarChave = (caminho) => caminho.reduce((s, k) => (typeof k === 'number' ? `${s}[${k}]` : s ? `${s}.${k}` : k), '')
const vazio = (r) => r === undefined || (Array.isArray(r) && r.length === 0) || (objeto(r) && Object.keys(r).length === 0)

function partesDaRegra(v) {
  if (typeof v === 'string') return { sev: v.toLowerCase(), resto: undefined }
  if (typeof v === 'number') return { sev: SEVERIDADE_EM_NUMERO[v], resto: undefined }
  if (Array.isArray(v)) return { sev: partesDaRegra(v[0]).sev, resto: v.slice(1) }
  if (objeto(v)) {
    const { level, ...resto } = v
    return { sev: typeof level === 'string' ? level.toLowerCase() : undefined, resto }
  }
  return { sev: undefined, resto: v }
}

// A new rule above off tightens, one that leaves loosens, and the severity can only go up with the same
// options.
function regraAperta(b, h) {
  if (h === undefined) return false
  const nh = SEVERIDADE[partesDaRegra(h).sev]
  if (nh === undefined) return false
  if (b === undefined) return nh > 0
  const pb = partesDaRegra(b)
  const ph = partesDaRegra(h)
  const nb = SEVERIDADE[pb.sev]
  if (nb === undefined || nh < nb) return false
  return (vazio(pb.resto) && vazio(ph.resto)) || iguais(pb.resto, ph.resto)
}

const ehRegra = (tipo, c) =>
  (tipo === 'biome' && c.length === 4 && c[0] === 'linter' && c[1] === 'rules' && c[3] !== 'recommended' && c[3] !== 'all') ||
  (tipo === 'oxlint' && ((c.length === 2 && c[0] === 'rules') || (c.length === 4 && c[0] === 'overrides' && typeof c[1] === 'number' && c[2] === 'rules')))

// The lists of section 9: an inclusion list tightens when it grows, and an exclusion list, when it shrinks. A
// missing tsconfig include and Biome files.includes mean everything, and so appearing or disappearing
// is not provable.
function tipoDaLista(tipo, c) {
  const k = c.join('.')
  if (tipo === 'tsconfig' && k === 'include') return { inclusao: true, ausenteETudo: true }
  if (tipo === 'tsconfig' && k === 'exclude') return { inclusao: false }
  if (tipo === 'biome' && k === 'files.includes') return { biome: true }
  if (tipo === 'biome' && k === 'plugins') return { inclusao: true }
  if (tipo === 'oxlint' && k === 'ignorePatterns') return { inclusao: false }
  return null
}
function listaAperta(lista, b, h) {
  if ((lista.ausenteETudo || lista.biome) && (b === undefined) !== (h === undefined)) return false
  const B = b ?? []
  const H = h ?? []
  if (!Array.isArray(B) || !Array.isArray(H)) return false
  const contem = (maior, menor) => menor.every((x) => maior.includes(x))
  if (lista.biome) {
    const nega = (x) => typeof x === 'string' && x.startsWith('!')
    return contem(H.filter((x) => !nega(x)), B.filter((x) => !nega(x))) && contem(B.filter(nega), H.filter(nega))
  }
  return lista.inclusao ? contem(H, B) : contem(B, H)
}

function rigorAperta(chave, b, h) {
  if (RIGOR.includes(chave)) return b !== true && h === true
  return b === true && h === false
}

function compararChaves(b, h, caminho, tipo, saida) {
  if (iguais(b, h)) return
  const lista = tipoDaLista(tipo, caminho)
  if (lista) {
    if (!listaAperta(lista, b, h)) saida.push(formatarChave(caminho))
    return
  }
  if (ehRegra(tipo, caminho)) {
    if (!regraAperta(b, h)) saida.push(formatarChave(caminho))
    return
  }
  if (tipo === 'tsconfig' && caminho.length === 2 && caminho[0] === 'compilerOptions' && [...RIGOR, ...RIGOR_AO_CONTRARIO].includes(caminho[1])) {
    if (!rigorAperta(caminho[1], b, h)) saida.push(formatarChave(caminho))
    return
  }
  if ((objeto(b) || b === undefined) && (objeto(h) || h === undefined)) {
    for (const k of [...new Set([...Object.keys(b ?? {}), ...Object.keys(h ?? {})])].sort()) compararChaves(b?.[k], h?.[k], [...caminho, k], tipo, saida)
    return
  }
  if (tipo === 'oxlint' && caminho.join('.') === 'overrides' && Array.isArray(b) && Array.isArray(h)) {
    for (let i = 0; i < Math.max(b.length, h.length); i++) {
      if (i >= b.length || i >= h.length) saida.push(formatarChave([...caminho, i]))
      else compararChaves(b[i], h[i], [...caminho, i], tipo, saida)
    }
    return
  }
  saida.push(formatarChave(caminho))
}

// Compares the base's effective config with the head's, and returns the paths of the keys that do not tighten.
// A new or deleted file is the trecho -, except a new tsconfig, which is compared with the reference.
export function compararConfig(caminho, base, head, referencia) {
  if (head === undefined) return ['-']
  const tipo = ferramenta(caminho)
  if (base === undefined) {
    if (tipo !== 'tsconfig' || !referencia) return ['-']
    const ref = referencia.compilerOptions ?? {}
    const novo = head.compilerOptions ?? {}
    return [...RIGOR, ...RIGOR_AO_CONTRARIO].filter((k) => novo[k] !== ref[k] && !rigorAperta(k, ref[k], novo[k])).map((k) => `compilerOptions.${k}`).sort()
  }
  const saida = []
  compararChaves(base, head, [], tipo, saida)
  return [...new Set(saida)].sort()
}

// The config of a file, through jsonc-parser. In tsconfig, a relative extends that exists in the repo
// resolves, with the compilerOptions merged; a package one, or one that does not exist, stays as text.
export function configEfetiva(caminho, ler, jsoncParser, vistos = new Set()) {
  const texto = ler(caminho)
  if (texto == null) return { erro: 'the file is missing' }
  const erros = []
  const config = jsoncParser.parse(texto, erros, { allowTrailingComma: true, disallowComments: false })
  if (erros.length) return { erro: `${jsoncParser.printParseErrorCode(erros[0].error)} at character ${erros[0].offset}` }
  if (!objeto(config)) return { erro: 'it is not an object' }
  if (ferramenta(caminho) !== 'tsconfig' || config.extends === undefined) return { config }
  const alvos = (Array.isArray(config.extends) ? config.extends : [config.extends]).map((e) => {
    if (typeof e !== 'string' || !/^\.\.?\//.test(e)) return null
    const alvo = posix.normalize(posix.join(posix.dirname(caminho), e))
    return [alvo, `${alvo}.json`].find((a) => !vistos.has(a) && ler(a) != null) ?? null
  })
  if (alvos.includes(null)) return { config }
  let opcoes = {}
  const herdado = {}
  for (const alvo of alvos) {
    const pai = configEfetiva(alvo, ler, jsoncParser, new Set([...vistos, caminho]))
    if (pai.erro) return { config }
    opcoes = { ...opcoes, ...(pai.config.compilerOptions ?? {}) }
    for (const k of ['extends', 'files', 'include', 'exclude']) if (pai.config[k] !== undefined) herdado[k] = pai.config[k]
  }
  const { extends: _, ...proprio } = config
  return { config: { ...herdado, ...proprio, compilerOptions: { ...opcoes, ...(config.compilerOptions ?? {}) } } }
}

// The line of the key in the head text: that of the key, or of the closest one that exists.
function linhaDaChave(texto, trecho, jsoncParser) {
  if (trecho === '-' || texto == null) return null
  const caminho = trecho.split('.').flatMap((parte) => {
    const m = /^(.*?)((?:\[\d+\])*)$/.exec(parte)
    return [m[1], ...[...m[2].matchAll(/\[(\d+)\]/g)].map((x) => Number(x[1]))].filter((x) => x !== '')
  })
  const raiz = jsoncParser.parseTree(texto, [], { allowTrailingComma: true })
  if (!raiz) return null
  for (let n = caminho.length; n > 0; n--) {
    const no = jsoncParser.findNodeAtLocation(raiz, caminho.slice(0, n))
    if (no) return linhaDoOffset(inicioDasLinhas(texto), no.parent?.type === 'property' ? no.parent.offset : no.offset)
  }
  return null
}

// The coverage reports (section 8): the istanbul json-summary, the node:test lcov and the
// Go cover.out. Each file path comes back in the repo: an absolute one loses the artifact root.
const LCOV = { LF: ['lines', 'total'], LH: ['lines', 'covered'], FNF: ['functions', 'total'], FNH: ['functions', 'covered'], BRF: ['branches', 'total'], BRH: ['branches', 'covered'] }
export function lerRelatorio(caminho, texto, { raiz = null, modulo } = {}) {
  const nome = caminho.split('/').pop()
  const pasta = posix.dirname(caminho)
  const doRepo = (p) => {
    if (!p.startsWith('/')) return p.replace(/^\.\//, '')
    if (!raiz || !p.startsWith(`${raiz}/`)) throw new ErroDeLeitura(`${p} is outside the root ${raiz ?? '(the artifact has no root)'} (the report ${caminho})`)
    return p.slice(raiz.length + 1)
  }
  if (nome === 'coverage-summary.json') {
    let j
    try {
      j = JSON.parse(texto)
    } catch (e) {
      throw new ErroDeLeitura(`não li o relatório ${caminho}: ${e.message}`)
    }
    return Object.entries(j).filter(([k]) => k !== 'total').map(([k, v]) => ({
      arquivo: doRepo(k),
      campos: Object.fromEntries(CAMPOS_DO_PISO.filter((c) => v[c]).map((c) => [c, { total: v[c].total, covered: v[c].covered }])),
    }))
  }
  if (nome === 'lcov.info') {
    const arquivos = []
    let atual = null
    for (const l of texto.split('\n')) {
      const [k, ...resto] = l.trim().split(':')
      const v = resto.join(':')
      if (k === 'SF') atual = { arquivo: doRepo(v), campos: {} }
      else if (k === 'end_of_record' && atual) {
        arquivos.push(atual)
        atual = null
      } else if (atual && LCOV[k]) {
        const [campo, parte] = LCOV[k]
        atual.campos[campo] ??= { total: 0, covered: 0 }
        atual.campos[campo][parte] = Number(v)
      }
    }
    return arquivos
  }
  if (nome === 'cover.out') {
    const blocos = new Map()
    for (const l of texto.split('\n')) {
      const m = /^(.+):(\d+\.\d+,\d+\.\d+) (\d+) (\d+)$/.exec(l.trim())
      if (!m) continue
      const k = `${m[1]}:${m[2]}`
      const antes = blocos.get(k)
      blocos.set(k, { importacao: m[1], n: Number(m[3]), vezes: Math.max(Number(m[4]), antes?.vezes ?? 0) })
    }
    const porArquivo = new Map()
    for (const { importacao, n, vezes } of blocos.values()) {
      const arquivo = modulo && importacao.startsWith(`${modulo}/`) ? posix.join(pasta, importacao.slice(modulo.length + 1)) : doRepo(importacao)
      const s = porArquivo.get(arquivo) ?? { total: 0, covered: 0 }
      s.total += n
      if (vezes > 0) s.covered += n
      porArquivo.set(arquivo, s)
    }
    return [...porArquivo].map(([arquivo, statements]) => ({ arquivo, campos: { statements } }))
  }
  return []
}

const truncar = (x) => Math.floor(x * 100 + 1e-9) / 100

// The coverage against the floor (section 8). The reports come from each one's package, with the files already in
// the repo path and only the product ones. Returns the occurrences and the floors that can go up.
export function compararCobertura(relatorios, piso, tocados, novos) {
  const pisos = Object.keys(piso.pacotes)
  const pacoteDoPiso = (arquivo) => pisos.filter((p) => arquivo.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0]
  const medidos = new Map()
  for (const r of relatorios) {
    for (const a of r.arquivos) {
      const p = pacoteDoPiso(a.arquivo) ?? r.pacote
      const m = medidos.get(p) ?? { campos: {}, arquivos: new Set() }
      medidos.set(p, m)
      m.arquivos.add(a.arquivo)
      for (const [c, v] of Object.entries(a.campos)) {
        m.campos[c] ??= { total: 0, covered: 0 }
        m.campos[c].total += v.total
        m.campos[c].covered += v.covered
      }
    }
  }
  const ocorrencias = []
  const podeSubir = []
  const conta = (arquivo, trecho) => ocorrencias.push({ metrica: 'cobertura', arquivo, linha: null, trecho })
  const tol = piso.tolerancia
  for (const [p, m] of medidos) {
    const doPiso = piso.pacotes[p]
    for (const c of CAMPOS_DO_PISO) {
      const s = m.campos[c]
      if (!s || s.total === 0) continue
      const medido = truncar((s.covered / s.total) * 100)
      if (!doPiso) {
        if (medido < META[c] - tol) conta(p, `${c}: ${medido.toFixed(2)}% < ${META[c]} - ${tol} (the target of a new package)`)
      } else if (doPiso[c] === undefined) conta(p, `${c}: the report has it, and the floor does not`)
      else {
        if (medido < doPiso[c] - tol) conta(p, `${c}: ${medido.toFixed(2)}% < ${doPiso[c]} - ${tol}`)
        if (medido > doPiso[c] + 1) podeSubir.push({ pacote: p, campo: c, piso: doPiso[c], medido })
      }
    }
  }
  for (const p of pisos) {
    const m = medidos.get(p)
    const doPacote = (lista) => lista.filter((a) => pacoteDoPiso(a) === p)
    if (!m) {
      if (doPacote(tocados).length) conta(p, 'no report, and the PR touches the package')
      continue
    }
    for (const a of doPacote(novos)) if (!m.arquivos.has(a)) conta(p, `${a} is new and is not in the report`)
  }
  podeSubir.sort((x, y) => (x.pacote < y.pacote ? -1 : x.pacote > y.pacote ? 1 : x.campo < y.campo ? -1 : 1))
  return { ocorrencias: ocorrencias.sort(ordem), podeSubir }
}

// The messages (section 11): what changed, what to use instead and the way out.
const TEXTOS = {
  supressao: ['a new suppression', 'fix what the tool points out', 'the exception, with the reason also in the directive'],
  any: ['a new explicit any', 'use the type, unknown with validation, or the library type', 'the exception'],
  'catch-vazio': ['a new empty catch', 'handle the error, or rethrow it with context', 'the exception, with the reason, without the comment inside'],
  'teste-pulado': ['a new skipped, focused or conditional test', 'fix the test, or delete it with the reason in the PR', 'the exception'],
  comentario: ['a new prose comment', 'put the intent in the name, the type or a test; a reference only as #N; a third-party constraint with the URL of the doc', 'the exception'],
  'funcao-complexidade': ['a new function, or one that crossed the complexity limit', 'extract functions, with names that say the intent', 'the exception'],
  'funcao-tamanho': ['a new function, or one that crossed the size limit', 'extract functions, with names that say the intent', 'the exception'],
  'funcao-parametros': ['a new function, or one that crossed the parameter limit', 'extract functions, with names that say the intent', 'the exception'],
  testes: ['the PR removes test declarations from this file, and the balance of the PR goes negative', 'keep the declarations, or move them without deleting', 'the exception of the file, with the minimum it keeps'],
  cobertura: ['the coverage', 'test the new code, or put the package back in the runner', 'the ADR and the new floor, with the order'],
  config: ['a quality key that does not tighten', 'leave the key as it was, or tighten it', 'the exception, with the path of the key'],
  'config-opaca': ['a change in an opaque file that already existed', 'leave the file as it was', 'the exception'],
}
export function mensagem(o) {
  const [oQue, lugar, saida] = TEXTOS[o.metrica]
  const onde = o.linha != null ? `${o.arquivo}:${o.linha}` : o.arquivo
  const trecho = o.metrica === 'testes' ? `the file keeps ${o.trecho}` : o.trecho === '-' ? 'the whole file' : o.trecho
  const excecao = o.metrica === 'cobertura' ? '' : ` (the line in ${PASTA}/excecoes: \`${o.metrica} · ${o.arquivo} · ${o.trecho} · <reason> · <expiry, up to 90 days from today>\`)`
  return `${onde}: ${oQue} (${trecho}). Instead: ${lugar}. The way out: ${saida}${excecao}.`
}

// The escape of escapeData and escapeProperty from @actions/core.
const dado = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const propriedade = (s) => dado(s).replace(/:/g, '%3A').replace(/,/g, '%2C')

export function anotacao(o) {
  const props = o.metrica === 'cobertura' ? [] : [`file=${propriedade(o.arquivo)}`, `line=${o.linha ?? 1}`]
  props.push(`title=${propriedade(`catraca ${o.metrica}`)}`)
  return `::${o.modo === 'erro' ? 'error' : 'warning'} ${props.join(',')}::${dado(mensagem(o))}`
}

// An annotation without a metric: the invalid ruler and the file the parser does not read.
function anotacaoDeErro(arquivo, linha, texto, nivel = 'error', titulo = 'catraca') {
  const props = [arquivo ? `file=${propriedade(arquivo)}` : null, linha ? `line=${linha}` : null, `title=${propriedade(titulo)}`].filter(Boolean)
  return `::${nivel} ${props.join(',')}::${dado(texto)}`
}
const anotacaoDaRegua = (erro, nivel) => {
  const m = /^([^:]+?)(?::(\d+))?: /.exec(erro)
  return anotacaoDeErro(m?.[1], m?.[2], `invalid ruler: ${erro}`, nivel)
}

// The trecho comes from the PR: in the summary, between backticks, with its backticks replaced by ' and without line breaks.
const codigo = (s) => `\`${String(s).replace(/`/g, "'").replace(/\r\n|\r|\n/g, ' ')}\``

export function resumo(ocorrencias, { modo, avisos = [], excecoesNovas = [], erros = [], naoLi = [], classeF = [] } = {}) {
  const partes = ['## The ratchet', '']
  for (const a of avisos) partes.push(`- ${a}`)
  for (const e of erros) partes.push(`- invalid ruler: ${codigo(e)}`)
  for (const n of naoLi) partes.push(`- não li ${codigo(n.arquivo)}: ${codigo(n.erro)}`)
  if (avisos.length || erros.length || naoLi.length) partes.push('')
  const emErro = ocorrencias.filter((o) => o.modo === 'erro').length
  const quantas = ocorrencias.length === 1 ? '1 occurrence' : `${ocorrencias.length} occurrences`
  partes.push(ocorrencias.length ? `${quantas}, ${emErro} at erro.` : 'No occurrences.', '')
  const metricas = [...new Set(ocorrencias.map((o) => o.metrica))].sort()
  for (const m of metricas) {
    const desta = ocorrencias.filter((o) => o.metrica === m)
    partes.push(`### ${m} (${desta[0].modo})`, '')
    for (const o of desta) partes.push(`- ${codigo(o.linha != null ? `${o.arquivo}:${o.linha}` : o.arquivo)} · ${codigo(o.trecho)}`)
    partes.push('')
  }
  // Class f does not count, and the list shows the owner when it goes up (section 16, decision 4).
  if (classeF.length) {
    partes.push('### The class f blocks (a third-party constraint), which do not count', '')
    for (const b of classeF) partes.push(`- ${codigo(`${b.arquivo}:${b.linha}`)} · ${codigo(b.trecho)}`)
    partes.push('')
  }
  if (excecoesNovas.length) {
    partes.push(`### The lines the PR adds or changes in ${PASTA}/excecoes`, '')
    for (const l of excecoesNovas) partes.push(`- ${codigo(l)}`)
    partes.push('')
  }
  if (modo === 'pr') partes.push(VEREDITO, '')
  return partes.join('\n')
}

// git and the checkout files, for the command line and the tests.
export function ligar(cwd) {
  return {
    git: (args) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] }),
    ler: (caminho) => {
      try {
        return readFileSync(resolve(cwd, caminho), 'utf8')
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'EISDIR' || e.code === 'ENOTDIR') return null
        throw e
      }
    },
  }
}

function mostrar(git, rev, caminho) {
  try {
    return git(['show', `${rev}:${caminho}`])
  } catch {
    return null
  }
}

// The ruler in a commit: the files of .prumo/qualidade/, without subfolders, by name.
function reguaDoCommit(git, rev) {
  const saida = git(['ls-tree', '-z', rev, `${PASTA}/`])
  const mapa = {}
  for (const item of saida.split('\0').filter(Boolean)) {
    const [info, caminho] = item.split('\t')
    if (info.split(' ')[1] !== 'blob') continue
    mapa[caminho.slice(PASTA.length + 1)] = mostrar(git, rev, caminho)
  }
  return mapa
}

// The ruler in the working tree: the versioned and the new ones, without those .gitignore ignores.
function reguaDaArvore(git, ler) {
  const mapa = {}
  for (const caminho of git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `${PASTA}/`]).split('\0').filter(Boolean)) {
    const nome = caminho.slice(PASTA.length + 1)
    if (nome.includes('/')) continue
    const texto = ler(caminho)
    if (texto != null) mapa[nome] = texto
  }
  return mapa
}

// The PR's ruler (sections 1 and 13): the base one, with the head's excecoes; the head one when the PR only tightens
// or when the base has no valid ruler.
function escolherRegua(base, head, hoje) {
  const temBase = base['catraca.json'] != null
  const temHead = head['catraca.json'] != null
  if (!temBase && !temHead) return { semRegua: true }
  const rb = temBase ? lerRegua({ 'catraca.json': base['catraca.json'], 'coverage-floor.json': base['coverage-floor.json'], excecoes: head.excecoes }, hoje) : null
  const rh = temHead ? lerRegua(head, hoje) : null
  if (rb?.ok) {
    if (rh?.ok && compararRegua(base, head).aperto) return { regua: rh, aviso: 'the PR only tightens the ruler: the head one applies' }
    return { regua: rb }
  }
  if (rh?.ok) return { regua: rh, aviso: 'the base has no valid ruler: the head one applies' }
  return { erros: [...new Set([...(rb?.erros ?? []), ...(rh?.erros ?? [])])] }
}

function branchPadrao(git) {
  try {
    return git(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']).trim().replace(/^origin\//, '')
  } catch {
    return 'main'
  }
}

function filtros(catraca) {
  const casa = (lista) => {
    const res = lista.map(globRegex)
    return (p) => res.some((re) => re.test(p))
  }
  const excluido = casa(catraca.excluir)
  const naoProduto = casa(catraca.naoProduto)
  const deTeste = casa(catraca.arquivosDeTeste)
  const ehConfig = casa(catraca.configs)
  const ehOpaca = casa(catraca.configsOpacas)
  const produto = (p) => !excluido(p) && !naoProduto(p)
  const teste = (p) => !excluido(p) && deTeste(p)
  return {
    excluido, produto, teste,
    config: (p) => p != null && !excluido(p) && ehConfig(p),
    opaca: (p) => p != null && !excluido(p) && ehOpaca(p),
    apiPublica: (p) => catraca.apiPublica.includes(p),
    // The ruler is not code: the excecoes line that covers a suppression carries the directive in the trecho.
    escopo: { supressao: (p) => !excluido(p) && !p.endsWith('.md') && !p.startsWith(`${PASTA}/`), any: produto, 'catch-vazio': produto, 'teste-pulado': teste },
  }
}

// Class f enters the matching of moved lines under a separate name: it is not a metric, and the summary lists
// only the block the PR adds.
const CLASSE_F = 'classe-f'
const COM_ARVORE = new Set(['tsjs', 'go'])
const vazia = { erro: null, ocorrencias: [], declaracoes: 0, comentarios: [], funcoes: [] }

// Go in a temporary directory, one file per folder, and a single call to the helper.
function lerGo(itens) {
  const dir = mkdtempSync(join(tmpdir(), 'catraca-go-'))
  try {
    const caminhos = itens.map((x, i) => {
      const destino = join(dir, String(i), posix.basename(x.caminho))
      mkdirSync(join(dir, String(i)))
      writeFileSync(destino, x.texto)
      return destino
    })
    const lidos = ajudanteGo(caminhos)
    return itens.map((x, i) => ocorrenciasGo(x.caminho, x.texto, lidos[caminhos[i]]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// pr and sessao (sections 1 to 7, 9 and 10).
async function medir(modo, { git, ler, hoje, escrever }) {
  const sessao = modo === 'sessao'
  let lado
  if (sessao) {
    const padrao = branchPadrao(git)
    git(['fetch', '-q', 'origin', padrao])
    const origem = `origin/${padrao}`
    const mb = git(['merge-base', origem, 'HEAD']).trim()
    lado = {
      revRegua: origem, revBase: mb, lerHead: ler, head: reguaDaArvore(git, ler), diff: git([...DIFF, mb]),
      semAdd: git(['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean),
    }
  } else {
    lado = { revRegua: 'HEAD^1', revBase: 'HEAD^1', lerHead: (p) => mostrar(git, 'HEAD', p), head: reguaDoCommit(git, 'HEAD'), diff: git([...DIFF, 'HEAD^1', 'HEAD']), semAdd: [] }
  }
  const base = reguaDoCommit(git, lado.revRegua)
  const escolha = escolherRegua(base, lado.head, hoje)
  const fim = (saida, ocorrencias, extras = {}) => {
    const texto = resumo(ocorrencias, { modo, ...extras })
    if (sessao) escrever(`${VEREDITO}\n`)
    return { saida, ocorrencias, resumo: texto, classeF: extras.classeF ?? [] }
  }
  if (escolha.semRegua) {
    escrever('the ratchet: the repo has no ruler.\n')
    return fim(0, [], { avisos: ['the repo has no ruler'] })
  }
  if (escolha.erros) {
    for (const e of escolha.erros) escrever(`${sessao ? `invalid ruler: ${e}` : anotacaoDaRegua(e)}\n`)
    return fim(1, [], { erros: escolha.erros })
  }
  const { catraca, excecoes } = escolha.regua
  const f = filtros(catraca)
  const ligada = (m) => modoDe(catraca.metricas[m]) !== 'desligada'
  // A removed line only pays when it counted at the base tip: without the base's valid exception that covered it.
  const excecoesDaBase = linhasDeExcecao(base.excecoes).map((l) => lerExcecao(l.texto, hoje).excecao).filter((e) => e && e.validade >= hoje)

  const arquivos = diffDoPr(lado.diff).filter((a) => !a.binario)
  for (const p of lado.semAdd) {
    const texto = ler(p)
    if (texto == null || texto.includes('\0')) continue
    arquivos.push({ anterior: null, arquivo: p, status: 'A', binario: false, acrescentadas: linhasDe(texto).map((t, i) => ({ linha: i + 1, texto: t })), removidas: [] })
  }
  const tocados = new Set(arquivos.flatMap((a) => [a.arquivo, a.anterior].filter(Boolean)))
  const comVencida = new Set(excecoes.filter((e) => e.validade < hoje).map((e) => e.arquivo))

  // What to read from each touched file. The functions match over all touched product files, and
  // so product TS/JS and Go are read at both ends, even without an added or removed
  // line.
  const comArvore = (p) => f.produto(p) && COM_ARVORE.has(linguagem(p))
  const leituras = arquivos.map((a) => ({
    head: a.arquivo && !f.excluido(a.arquivo) && (a.acrescentadas.length || comVencida.has(a.arquivo) || f.teste(a.arquivo) || comArvore(a.arquivo))
      ? lado.lerHead(a.arquivo) : null,
    base: a.anterior && !f.excluido(a.anterior) && (a.removidas.length || f.teste(a.anterior) || comArvore(a.anterior))
      ? mostrar(git, lado.revBase, a.anterior) : null,
  }))
  const itens = arquivos.flatMap((a, i) => [
    { caminho: a.arquivo, texto: leituras[i].head, lado: 'head', i },
    { caminho: a.anterior, texto: leituras[i].base, lado: 'base', i },
  ]).filter((x) => x.texto != null)
  const analises = arquivos.map(() => ({ head: null, base: null }))
  const doGo = itens.filter((x) => linguagem(x.caminho) === 'go')
  if (doGo.length) lerGo(doGo).forEach((r, k) => { analises[doGo[k].i][doGo[k].lado] = r })
  let parseSync
  for (const x of itens) {
    const lingua = linguagem(x.caminho, primeiraLinha(x.texto))
    if (lingua === 'go') continue
    let r = vazia
    if (lingua === 'tsjs') {
      parseSync ??= (await carregarParser()).parseSync
      r = ocorrenciasTs(x.caminho, x.texto, parseSync)
    } else if (lingua === 'bash' || lingua === 'texto') r = { ...vazia, ocorrencias: supressoesDoTexto(x.texto, lingua) }
    analises[x.i][x.lado] = r
  }

  const naoLi = []
  const acrescentadas = []
  const antigas = []
  const removidas = []
  const declaracoes = { base: {}, head: {} }
  const blocos = []
  const linhasDeBloco = []
  const removidasDeBloco = []
  const funcoes = { base: [], head: [] }
  const contextoDe = (p) => ({ lingua: linguagem(p), apiPublica: f.apiPublica(p), hostsProprios: catraca.hostsProprios })
  // The product prose (g) and outside URL (f) blocks, with the content lines and the trecho, the
  // normalized text of the first of them.
  const blocosQueContam = (p, texto, r) => {
    const linhas = texto.split('\n')
    const lingua = linguagem(p)
    const saida = []
    for (const b of blocosDeComentario(r.comentarios)) {
      const classe = classeDoBloco(b, contextoDe(p))
      const conteudo = linhasDeConteudo(b)
      if ((classe !== 'g' && classe !== 'f') || !conteudo.length) continue
      const metrica = classe === 'g' ? 'comentario' : CLASSE_F
      if (metrica === 'comentario' && !ligada('comentario')) continue
      const texto1 = (l) => normalizar(linhas[l - 1] ?? '', lingua)
      saida.push({ metrica, conteudo, trecho: texto1(conteudo[0]), textoDe: texto1 })
    }
    return saida
  }

  for (const [i, a] of arquivos.entries()) {
    const id = a.arquivo ?? a.anterior
    const rh = analises[i].head
    if (rh) {
      if (rh.erro) {
        naoLi.push({ arquivo: a.arquivo, erro: rh.erro })
        continue
      }
      const texto = leituras[i].head
      if (f.teste(a.arquivo) && COM_ARVORE.has(linguagem(a.arquivo))) declaracoes.head[id] = rh.declaracoes
      const novas = new Set(a.acrescentadas.map((x) => x.linha))
      for (const o of rh.ocorrencias) {
        if (!f.escopo[o.metrica](a.arquivo) || !ligada(o.metrica)) continue
        const oc = { metrica: o.metrica, arquivo: a.arquivo, linha: o.linha, trecho: o.trecho }
        if (novas.has(o.linha)) acrescentadas.push(oc)
        else antigas.push({ ...oc, nova: false })
      }
      if (f.produto(a.arquivo)) {
        for (const b of blocosQueContam(a.arquivo, texto, rh)) {
          const bloco = { metrica: b.metrica, arquivo: a.arquivo, trecho: b.trecho, primeira: b.conteudo[0], acrescentadas: b.conteudo.filter((l) => novas.has(l)) }
          blocos.push(bloco)
          for (const l of bloco.acrescentadas) linhasDeBloco.push({ metrica: b.metrica, arquivo: a.arquivo, linha: l, trecho: b.textoDe(l), bloco })
        }
        funcoes.head.push(...rh.funcoes.map((fn) => ({ ...fn, arquivo: a.arquivo })))
      }
    }
    const rb = analises[i].base
    if (rb && !rb.erro) {
      const texto = leituras[i].base
      if (f.teste(a.anterior) && COM_ARVORE.has(linguagem(a.anterior))) declaracoes.base[id] = rb.declaracoes
      const velhas = new Set(a.removidas.map((x) => x.linha))
      for (const o of rb.ocorrencias) {
        if (!velhas.has(o.linha) || !f.escopo[o.metrica](a.anterior)) continue
        if (excecoesDaBase.some((e) => cobre(e, { ...o, arquivo: a.anterior }))) continue
        removidas.push({ metrica: o.metrica, trecho: o.trecho })
      }
      if (f.produto(a.anterior)) {
        for (const b of blocosQueContam(a.anterior, texto, rb)) {
          if (b.metrica === 'comentario' && excecoesDaBase.some((e) => cobre(e, { metrica: 'comentario', arquivo: a.anterior, trecho: b.trecho }))) continue
          for (const l of b.conteudo) if (velhas.has(l)) removidasDeBloco.push({ metrica: b.metrica, trecho: b.textoDe(l) })
        }
        funcoes.base.push(...rb.funcoes.map((fn) => ({ ...fn, arquivo: a.anterior })))
      }
    }
  }

  const { novas, movidas } = casarMovidas(acrescentadas, removidas)
  // A block counts when it has an added content line that was not moved, at the first added content
  // line; an old block only counts again through an expired exception.
  const blocosNovos = new Set(casarMovidas(linhasDeBloco, removidasDeBloco).novas.map((x) => x.bloco))
  const comentarios = blocos.filter((b) => b.metrica === 'comentario')
    .map((b) => ({ metrica: 'comentario', arquivo: b.arquivo, linha: b.acrescentadas[0] ?? b.primeira, trecho: b.trecho, nova: blocosNovos.has(b) }))
  const classeF = blocos.filter((b) => b.metrica === CLASSE_F && blocosNovos.has(b))
    .map((b) => ({ arquivo: b.arquivo, linha: b.acrescentadas[0], trecho: b.trecho })).sort(porLugar)
  const limites = Object.fromEntries(METRICAS_DE_FUNCAO.filter(ligada).map((m) => [m, catraca.metricas[m].limite]))
  const contadas = aplicarExcecoes([
    ...novas.map((o) => ({ ...o, nova: true })), ...movidas.map((o) => ({ ...o, nova: false })), ...antigas, ...comentarios,
    ...casarFuncoes(funcoes.base, funcoes.head, limites),
  ], excecoes, hoje, tocados)
  const validas = excecoes.filter((e) => e.validade >= hoje)
  const testes = ligada('testes') ? saldoDeTestes(declaracoes.base, declaracoes.head, validas) : []

  const configs = []
  if (ligada('config') && arquivos.some((a) => f.config(a.arquivo) || f.config(a.anterior))) {
    const jsoncParser = await carregarJsonc()
    const lerBase = (p) => mostrar(git, lado.revBase, p)
    for (const a of arquivos) {
      const naBase = f.config(a.anterior)
      const noHead = f.config(a.arquivo)
      if (!naBase && !noHead) continue
      const h = noHead ? configEfetiva(a.arquivo, lado.lerHead, jsoncParser) : null
      if (h?.erro) {
        naoLi.push({ arquivo: a.arquivo, erro: h.erro })
        continue
      }
      // A base that does not read counts as a new file: the tsconfig against the reference, and the others with -.
      const b = naBase ? configEfetiva(a.anterior, lerBase, jsoncParser) : null
      const baseLe = naBase && !b.erro
      const ref = !baseLe && noHead && catraca.tsconfigReferencia ? configEfetiva(catraca.tsconfigReferencia, lerBase, jsoncParser).config ?? null : null
      const arquivo = noHead ? a.arquivo : a.anterior
      for (const trecho of compararConfig(arquivo, baseLe ? b.config : undefined, noHead ? h.config : undefined, ref)) {
        configs.push({ metrica: 'config', arquivo, linha: noHead ? linhaDaChave(lado.lerHead(a.arquivo), trecho, jsoncParser) : null, trecho, nova: true })
      }
    }
  }

  // The opaque config (section 9): a change in a file that already existed, or its removal. A new
  // file does not count. The occurrence goes on the first added line, or without a line.
  const opacas = []
  if (ligada('config-opaca')) {
    for (const a of arquivos) {
      if (!f.opaca(a.anterior) || (a.arquivo === a.anterior && !a.acrescentadas.length && !a.removidas.length)) continue
      const arquivo = f.opaca(a.arquivo) ? a.arquivo : a.anterior
      opacas.push({ metrica: 'config-opaca', arquivo, linha: arquivo === a.arquivo ? (a.acrescentadas[0]?.linha ?? null) : null, trecho: '-', nova: true })
    }
  }

  const ocorrencias = [...contadas, ...testes, ...aplicarExcecoes([...configs, ...opacas], excecoes, hoje, tocados)]
    .map(({ metrica, arquivo, linha, trecho }) => ({ metrica, arquivo, linha, trecho, modo: modoDe(catraca.metricas[metrica]) }))
    .sort(ordem)
  for (const n of naoLi) escrever(`${sessao ? `não li ${n.arquivo}: ${n.erro}` : anotacaoDeErro(n.arquivo, null, `não li ${n.arquivo}: ${n.erro}`)}\n`)
  for (const o of ocorrencias) escrever(`${sessao ? `catraca ${o.metrica} (${o.modo}): ${mensagem(o)}` : anotacao(o)}\n`)
  const excecoesNovas = (arquivos.find((a) => a.arquivo === `${PASTA}/excecoes`)?.acrescentadas ?? [])
    .map((x) => x.texto.trim()).filter((t) => t !== '' && !t.startsWith('#'))
  const saida = naoLi.length || ocorrencias.some((o) => o.modo === 'erro') ? 1 : 0
  return fim(saida, ocorrencias, { avisos: escolha.aviso ? [escolha.aviso] : [], excecoesNovas, naoLi, classeF })
}

// The push to main: the HEAD ruler, and only the report of the expired exception and of the one that expires in 14 days.
function relatarMain({ git, hoje, escrever }) {
  const mapa = reguaDoCommit(git, 'HEAD')
  if (mapa['catraca.json'] == null) {
    escrever('the ratchet: the repo has no ruler.\n')
    return { saida: 0, ocorrencias: [], resumo: resumo([], { modo: 'main', avisos: ['the repo has no ruler'] }) }
  }
  const r = lerRegua(mapa, hoje)
  if (!r.ok) {
    for (const e of r.erros) escrever(`${anotacaoDaRegua(e, 'warning')}\n`)
    return { saida: 0, ocorrencias: [], resumo: resumo([], { modo: 'main', erros: r.erros }) }
  }
  const avisos = []
  for (const e of r.excecoes) {
    const linha = `${e.regra} · ${e.arquivo} · ${e.trecho}`
    let texto = null
    if (e.validade < hoje) texto = `the exception that expired on ${e.validade} counts again in the PR that touches ${e.arquivo}: remove the occurrence, or renew the exception with the owner's order (${linha})`
    else if (diasEntre(hoje, e.validade) <= AVISO_DE_VENCIMENTO) texto = `the exception expires on ${e.validade}: remove the occurrence before then, or renew the exception with the owner's order (${linha})`
    if (!texto) continue
    avisos.push(texto)
    escrever(`${anotacaoDeErro(`${PASTA}/excecoes`, e.linha, texto, 'warning', 'catraca exceção')}\n`)
  }
  return { saida: 0, ocorrencias: [], resumo: resumo([], { modo: 'main', avisos }) }
}

const moduloDoGo = (texto) => /^module\s+"?([^\s"]+)"?/m.exec(texto ?? '')?.[1]

// The reports of the RELATORIOS folder: one subfolder per artifact, with the root and the reports in the
// repo path. Only product files count.
function lerRelatorios(pasta, ler, produto) {
  if (!pasta || !existsSync(pasta)) return []
  const relatorios = []
  for (const artefato of readdirSync(pasta, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const dir = join(pasta, artefato)
    const raiz = (ler(join(dir, 'raiz')) ?? '').trim() || null
    for (const rel of readdirSync(dir, { recursive: true }).map(String).sort()) {
      const nome = posix.basename(rel)
      const resumoIstanbul = nome === 'coverage-summary.json' && posix.basename(posix.dirname(rel)) === 'coverage'
      if (!resumoIstanbul && nome !== 'lcov.info' && nome !== 'cover.out') continue
      const pacote = posix.dirname(resumoIstanbul ? posix.dirname(rel) : rel)
      const modulo = nome === 'cover.out' ? moduloDoGo(ler(posix.join(pacote, 'go.mod'))) : undefined
      const arquivos = lerRelatorio(rel, ler(join(dir, rel)) ?? '', { raiz, modulo }).filter((a) => produto(a.arquivo))
      relatorios.push({ pacote, arquivos })
    }
  }
  return relatorios
}

// The cobertura job (section 8).
function cobrir({ git, ler, hoje, escrever, env }) {
  const push = env.GITHUB_EVENT_NAME === 'push'
  const head = reguaDoCommit(git, 'HEAD')
  let escolha
  if (push) {
    if (head['catraca.json'] == null) escolha = { semRegua: true }
    else {
      const r = lerRegua(head, hoje)
      escolha = r.ok ? { regua: r } : { erros: r.erros }
    }
  } else escolha = escolherRegua(reguaDoCommit(git, 'HEAD^1'), head, hoje)
  const modoDoResumo = push ? 'main' : 'pr'
  if (escolha.semRegua) {
    escrever('the ratchet: the repo has no ruler.\n')
    return { saida: 0, ocorrencias: [], resumo: resumo([], { modo: modoDoResumo, avisos: ['the repo has no ruler'] }) }
  }
  if (escolha.erros) {
    for (const e of escolha.erros) escrever(`${anotacaoDaRegua(e, push ? 'warning' : 'error')}\n`)
    return { saida: push ? 0 : 1, ocorrencias: [], resumo: resumo([], { modo: modoDoResumo, erros: escolha.erros }) }
  }
  const { catraca, piso } = escolha.regua
  const modo = modoDe(catraca.metricas.cobertura)
  const avisos = escolha.aviso ? [escolha.aviso] : []
  if (modo === 'desligada') {
    escrever('the ratchet: the cobertura metric is desligada.\n')
    return { saida: 0, ocorrencias: [], resumo: resumo([], { modo: modoDoResumo, avisos: [...avisos, 'the cobertura metric is desligada'] }) }
  }
  const { produto } = filtros(catraca)
  const relatorios = lerRelatorios(env.RELATORIOS, ler, produto)
  let tocados = []
  let novos = []
  if (!push) {
    const arquivos = diffDoPr(git([...DIFF, 'HEAD^1', 'HEAD'])).filter((a) => !a.binario)
    tocados = [...new Set(arquivos.flatMap((a) => [a.arquivo, a.anterior]).filter((p) => p && produto(p)))]
    novos = arquivos.filter((a) => a.status === 'A' && produto(a.arquivo) && ['tsjs', 'go'].includes(linguagem(a.arquivo)) && !/\.d\.[mc]?ts$/.test(a.arquivo)).map((a) => a.arquivo)
  }
  const r = compararCobertura(relatorios, piso, tocados, novos)
  if (push) {
    for (const s of r.podeSubir) {
      const texto = `o piso de ${s.pacote} pode subir: ${s.campo} ${s.piso} → ${s.medido}`
      avisos.push(texto)
      escrever(`${texto}\n`)
    }
    return { saida: 0, ocorrencias: [], resumo: resumo([], { modo: 'main', avisos }) }
  }
  const ocorrencias = r.ocorrencias.map((o) => ({ ...o, modo }))
  for (const o of ocorrencias) escrever(`${anotacao(o)}\n`)
  return { saida: ocorrencias.some((o) => o.modo === 'erro') ? 1 : 0, ocorrencias, resumo: resumo(ocorrencias, { modo: 'pr', avisos }) }
}

// The command line binds rodar to git, to the checkout files, to today's date in São Paulo and to
// stdout. Returns the exit code, the occurrences and the summary.
export async function rodar(modo, { cwd, hoje, git, ler, escrever, env = {} }) {
  if (!MODOS_DA_LINHA.includes(modo)) {
    escrever('usage: node catraca.mjs pr | main | sessao | cobertura\n')
    return { saida: 2, ocorrencias: [], resumo: '' }
  }
  const io = { cwd, hoje, git, ler, escrever, env }
  try {
    if (modo === 'main') return relatarMain(io)
    if (modo === 'cobertura') return cobrir(io)
    return await medir(modo, io)
  } catch (e) {
    if (!(e instanceof ErroDeLeitura)) throw e
    escrever(`${anotacaoDeErro(null, null, e.message)}\n`)
    return { saida: 1, ocorrencias: [], resumo: '' }
  }
}

export const hojeEmSaoPaulo = (agora = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(agora)

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cwd = process.cwd()
  const escrever = (t) => process.stdout.write(t)
  if (process.argv.length !== 3) {
    escrever('usage: node catraca.mjs pr | main | sessao | cobertura\n')
    process.exitCode = 2
  } else {
    try {
      const r = await rodar(process.argv[2], { cwd, hoje: hojeEmSaoPaulo(), ...ligar(cwd), escrever, env: process.env })
      if (r.resumo && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, r.resumo)
      process.exitCode = r.saida
    } catch (e) {
      escrever(`::error title=catraca::${dado(`the ratchet failed: ${e.stack ?? e}`)}\n`)
      process.exitCode = 1
    }
  }
}
