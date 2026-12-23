#!/usr/bin/env node
/*
 * Validates this site's corpus, then inlines the engine and the content into a
 * single self-contained dist/index.html.
 *
 * The Artifact CSP blocks every external host, so nothing may stay linked.
 * Validation runs first and refuses to build on a bad corpus - a typo in an
 * entry is invisible in the rendered page until you happen to land on that
 * day, so it has to fail here instead.
 *
 *   node lib/build.js
 */
const fs = require('fs');
const path = require('path');
const { themeCSS, validatePalette } = require('./themes');
const EXPR = require('../engine/expr.js');

/* The engine is shared by every site and lives beside this file. The site being
 * built is the working directory, which is how `npm run build` invokes it from
 * inside a site. Keeping those two apart is the whole point of _shared: there
 * used to be one copy of the engine per site and no upstream, so every engine
 * change was a hand-propagation to N directories. */
const SHARED = path.join(__dirname, '..');
const ENGINE = path.join(SHARED, 'engine');
const ROOT = process.cwd();
const CONTENT = path.join(ROOT, 'content');
const DIST = path.join(ROOT, 'dist');

if (!fs.existsSync(path.join(ROOT, 'site.js'))) {
  console.error('No site.js in ' + ROOT + '\n\nRun this from inside a site directory, ' +
    'usually as `npm run build`.');
  process.exit(1);
}

const CORE_REQUIRED = ['id', 'track', 'title', 'source', 'idea', 'why',
  'failureMode', 'experiment', 'reflection', 'deepDive'];

/* What happened when somebody looked again. `single` and `overclaimed` exist
 * because a four-value version of this list had nowhere to put a finding that
 * was never re-run, or one that is real but sold far past its effect size -
 * both ended up filed as something stronger than the evidence supports.
 * `statute` is not a finding at all and carries a date and a source instead. */
const REPLICATION = ['replicated', 'single', 'contested', 'failed',
  'overclaimed', 'craft', 'statute'];

/* The verdicts that describe a measured effect, and therefore owe an interval.
 * Craft has no trial behind it and statute is legislated, so neither does. */
const MEASURED = ['replicated', 'single', 'contested', 'failed', 'overclaimed'];

function contentFiles() {
  if (!fs.existsSync(CONTENT)) return [];
  return fs.readdirSync(CONTENT).filter(f => f.endsWith('.js')).sort();
}

/* Raw-source checks. These have to run on the text rather than the parsed
 * strings: `\P` parses silently to `P`, so a mistyped `\n\n` is undetectable
 * after the fact. The em dash check enforces a house rule that is otherwise
 * only caught by reading every entry. */
function checkSource(file, text) {
  const errs = [];
  const legal = new Set(['n', '"', "'", '\\', 't', 'r', 'u', '/']);
  const re = /\\(.)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (!legal.has(m[1])) {
      const line = text.slice(0, m.index).split('\n').length;
      errs.push(`${file}:${line} suspicious escape \\${m[1]} (meant \\n?)`);
    }
  }
  if (text.includes('—')) {
    const line = text.slice(0, text.indexOf('—')).split('\n').length;
    errs.push(`${file}:${line} em dash found, use spaced hyphens`);
  }
  /* paras() splits on \n\n and nothing else, so a lone \n renders as a space
     and silently joins two lines the author meant to keep apart. Invisible in
     the source, invisible in review, visible only on the day that entry comes
     up - which is the same reason the escape check above exists. */
  const runs = /(?:\\n)+/g;
  let r;
  while ((r = runs.exec(text)) !== null) {
    if (r[0].length === 2) {
      const line = text.slice(0, r.index).split('\n').length;
      errs.push(`${file}:${line} lone \\n - paragraphs break on \\n\\n, a single one renders as a space`);
    }
  }
  /* Markdown is not rendered anywhere in the page, so a heading or a bullet
     reaches the reader as literal ## or *. */
  const md = /\\n#{1,6} |\*\*/.exec(text);
  if (md) {
    const line = text.slice(0, md.index).split('\n').length;
    errs.push(`${file}:${line} markdown found ("${md[0].trim()}") - it is rendered as plain text`);
  }
  return errs;
}

function loadSite() {
  const p = path.join(ROOT, 'site.js');
  if (!fs.existsSync(p)) return { config: null, errs: ['no site.js at the project root'] };
  const win = {};
  try {
    new Function('window', fs.readFileSync(p, 'utf8'))(win);
  } catch (e) {
    return { config: null, errs: [`site.js: failed to parse - ${e.message}`] };
  }
  return { config: win.SITE || null, errs: win.SITE ? [] : ['site.js: did not set window.SITE'] };
}

function loadEntries() {
  const win = { LESSONS: [] };
  const errs = [];
  for (const f of contentFiles()) {
    const text = fs.readFileSync(path.join(CONTENT, f), 'utf8');
    errs.push(...checkSource(f, text));
    try {
      new Function('window', text)(win);
    } catch (e) {
      errs.push(`${f}: failed to parse - ${e.message}`);
    }
  }
  return { entries: win.LESSONS, errs };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function validateConfig(cfg) {
  const errs = [];
  if (!cfg) return ['no config'];
  for (const k of ['key', 'slug', 'name', 'tagline', 'tracks']) {
    if (!cfg[k]) errs.push(`site.js: missing ${k}`);
  }
  if (cfg.tracks && !cfg.tracks.every(t => t && t.id && t.name)) {
    errs.push('site.js: every track needs an id and a name');
  }
  if (cfg.review && !['leitner', 'none'].includes(cfg.review)) {
    errs.push(`site.js: unknown review model "${cfg.review}"`);
  }
  if (cfg.gate && !cfg.gate.label) errs.push('site.js: a gate needs a label');
  /* The tag is written into the page and handed to toLocaleDateString on every
     render, where a malformed one throws and ships a page with nothing on it.
     zh_CN is the usual slip: it is how a POSIX locale is spelled, and it is
     not a BCP 47 tag. */
  if (cfg.lang !== undefined) {
    let ok = typeof cfg.lang === 'string';
    try { if (ok) Intl.getCanonicalLocales(cfg.lang); } catch (e) { ok = false; }
    if (!ok) errs.push(`site.js: lang "${cfg.lang}" is not a BCP 47 language tag, such as zh-CN`);
  }
  /* A verdict-filtered cheatsheet reads a field that only the evidence gate
     puts there, so without the gate it builds clean and renders an empty page.
     An opt-in cheatsheet reads no such field and is legal anywhere. */
  if (cfg.cheatsheet && cfg.cheatsheet.verdicts) {
    const v = cfg.cheatsheet.verdicts;
    if (!cfg.evidenceGate) {
      errs.push('site.js: cheatsheet.verdicts needs evidenceGate - it filters on the replication verdict');
    }
    if (!Array.isArray(v) || !v.length) {
      errs.push('site.js: cheatsheet.verdicts must be a non-empty array');
    } else {
      for (const x of v) {
        if (!REPLICATION.includes(x)) {
          errs.push(`site.js: cheatsheet.verdicts has unknown verdict "${x}"`);
        }
      }
    }
  }
  errs.push(...validatePalette(cfg.palette).map(e => 'site.js: ' + e));
  return errs;
}

function validate(cfg, entries) {
  const errs = [];
  const seen = new Set();
  const perTrack = {};
  let cheatRows = 0;
  const trackIds = (cfg.tracks || []).map(t => t.id);
  const levelIds = Object.keys(cfg.levels || {});
  const needsRecall = cfg.review !== 'none';
  const extra = cfg.extraRequired || [];

  if (!entries.length) errs.push('corpus is empty');

  for (const l of entries) {
    const where = l && l.id ? l.id : '(missing id)';
    if (!l || typeof l !== 'object') { errs.push('non-object entry'); continue; }

    for (const k of CORE_REQUIRED.concat(extra)) {
      if (!l[k] || String(l[k]).trim() === '') errs.push(`${where}: missing ${k}`);
    }
    if (needsRecall && (!l.recall || !l.recall.q || !l.recall.a)) {
      errs.push(`${where}: missing recall q/a`);
    }

    if (seen.has(l.id)) errs.push(`${where}: duplicate id`);
    seen.add(l.id);

    if (!trackIds.includes(l.track)) errs.push(`${where}: unknown track "${l.track}"`);
    if (levelIds.length && !levelIds.includes(l.level)) errs.push(`${where}: unknown level "${l.level}"`);

    // Sequence order and library links depend on ids being URL-clean slugs.
    if (l.id && !/^[a-z0-9-]+$/.test(l.id)) errs.push(`${where}: id is not a clean slug`);

    // An expiry that does not parse silently never fires, which is the worst
    // outcome for a mechanic whose whole job is to make staleness loud.
    if (l.expires !== undefined) {
      if (!cfg.expiry) errs.push(`${where}: has expires but the site does not enable expiry`);
      if (!ISO_DATE.test(String(l.expires))) errs.push(`${where}: expires "${l.expires}" is not YYYY-MM-DD`);
    }
    if (l.forecast !== undefined) {
      if (!cfg.forecastBook) errs.push(`${where}: has a forecast but the site has no forecast book`);
      if (!l.forecast.q) errs.push(`${where}: forecast has no question`);
      if (l.forecast.resolvesOn && !ISO_DATE.test(String(l.forecast.resolvesOn))) {
        errs.push(`${where}: forecast.resolvesOn "${l.forecast.resolvesOn}" is not YYYY-MM-DD`);
      }
    }
    if (l.gateIntro !== undefined && !cfg.gate) {
      errs.push(`${where}: has gateIntro but the site has no gate`);
    }

    if (cfg.evidenceGate) {
      for (const k of ['evidence', 'replication']) {
        if (!l[k] || String(l[k]).trim() === '') errs.push(`${where}: missing ${k}`);
      }
      if (l.replication && !REPLICATION.includes(l.replication)) {
        errs.push(`${where}: unknown replication "${l.replication}" (one of ${REPLICATION.join(', ')})`);
      }
      // An interval quoted one-sided reads as precision it does not have, so
      // half an interval is refused where none at all would have been allowed.
      if (l.interval) {
        for (const b of ['lo', 'hi']) {
          if (typeof l.interval[b] !== 'number') errs.push(`${where}: interval.${b} must be a number`);
        }
      } else if (cfg.requireInterval && MEASURED.includes(l.replication)) {
        // Only worth demanding where the field reports intervals as a matter of
        // course. Historical simulation and single proportions do not have one,
        // and a corpus that insists gets invented numbers instead of honest gaps.
        errs.push(`${where}: replication "${l.replication}" needs an interval with lo and hi`);
      }
      if (l.replication === 'statute') {
        if (!ISO_DATE.test(String(l.asAt))) errs.push(`${where}: statute needs asAt as YYYY-MM-DD`);
        if (!l.sourceUrl) errs.push(`${where}: statute needs a sourceUrl to the primary source`);
      }
      if (l.verifiedOn !== undefined && !ISO_DATE.test(String(l.verifiedOn))) {
        errs.push(`${where}: verifiedOn "${l.verifiedOn}" is not YYYY-MM-DD`);
      }
    } else if (l.evidence !== undefined || l.replication !== undefined) {
      errs.push(`${where}: carries evidence fields but the site has no evidenceGate`);
    }

    /* Under a verdict filter the corpus decides who appears, so a qualifying
       entry with no line is a hole in the page and a line on a verdict that
       never renders is dead content. Both are silent without this. Under the
       opt-in model the line is itself the selection, so only its shape is
       checked. */
    if (cfg.cheatsheet) {
      const verdicts = cfg.cheatsheet.verdicts;
      const qualifies = verdicts ? verdicts.includes(l.replication) : true;
      if (l.cheat === undefined) {
        if (verdicts && qualifies) {
          errs.push(`${where}: "${l.replication}" is on the cheatsheet and needs a cheat line`);
        }
      } else if (!qualifies) {
        errs.push(`${where}: has a cheat line but "${l.replication}" never reaches the cheatsheet`);
      } else if (String(l.cheat).trim() === '') {
        errs.push(`${where}: cheat is empty`);
      } else if (/\n/.test(String(l.cheat))) {
        errs.push(`${where}: cheat must be one line - the cheatsheet renders it as a single row`);
      }
      if (l.cheat !== undefined) cheatRows++;
    } else if (l.cheat !== undefined) {
      errs.push(`${where}: carries a cheat line but the site has no cheatsheet`);
    }

    if (l.compute !== undefined) {
      const fieldIds = ((cfg.profile || {}).fields || []).map(f => f.id);
      if (!fieldIds.length) {
        errs.push(`${where}: has a compute but the site declares no profile fields`);
      }
      if (!l.compute.question) errs.push(`${where}: compute has no question`);
      if (!l.compute.expr) {
        errs.push(`${where}: compute has no expr`);
      } else {
        // Compiled here so a malformed sum fails the build rather than
        // rendering as a blank answer on the day that entry comes up.
        try {
          EXPR.compile(l.compute.expr);
          for (const n of EXPR.names(l.compute.expr)) {
            if (!fieldIds.includes(n)) {
              errs.push(`${where}: compute.expr names "${n}", which is not a profile field`);
            }
          }
        } catch (e) {
          errs.push(`${where}: compute.expr will not parse - ${e.message}`);
        }
      }
    }

    perTrack[l.track] = (perTrack[l.track] || 0) + 1;
  }

  for (const t of trackIds) {
    if (!perTrack[t]) errs.push(`track "${t}" has no entries`);
  }

  // A declared cheatsheet with nothing on it is a blank tab, which reads as a
  // broken page rather than as a corpus with nothing worth compressing.
  if (cfg.cheatsheet && !cheatRows) {
    errs.push('the cheatsheet is on but no entry carries a cheat line');
  }

  return { errs, perTrack };
}

/* A literal </script> inside inlined JS would close the tag early. */
const guard = js => js.replace(/<\/script/gi, '<\\/script');

const escapeHTML = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/* The four strings in the page shell that app.js never touches, so a site in
 * another language has them replaced here or ships them in English. Each is
 * matched together with its markup, so the swap lands on that one string.
 *
 * A declared language opens the page as the html tag itself, which the parser
 * makes the root element - where :lang() in the stylesheet and a screen reader
 * both look for it. A site that declares neither passes through untouched. */
const SHELL_COPY = [
  ['skipLink', 'Skip to today\'s entry', s => `<a class="skip" href="#field">${s}</a>`],
  ['stampLabel', 'Entry', s => `<span class="stamp__label">${s}</span>`],
  ['navLabel', 'Sections', s => `<nav class="nav" id="nav" aria-label="${s}">`],
  ['themeToggleLabel', 'Switch colour theme', s => `<button class="ghost" id="theme-toggle" aria-label="${s}">`]
];

function localiseShell(shell, cfg) {
  const copy = cfg.copy || {};
  let html = shell;
  for (const [key, english, markup] of SHELL_COPY) {
    if (copy[key]) html = html.replace(markup(english), () => markup(escapeHTML(copy[key])));
  }
  return cfg.lang ? `<html lang="${escapeHTML(cfg.lang)}">\n` + html : html;
}

/* The one thing a built page links rather than carries: the site's own view
 * counter. The page needs nothing from it, so a copy opened offline or as an
 * Artifact, where the request fails, only goes without the number. */
const VIEW_COUNTER = '<script src="/views.js" defer></script>\n';

function assemble(cfg, mode) {
  const shell = localiseShell(fs.readFileSync(path.join(ENGINE, 'index.html'), 'utf8'), cfg);
  const files = contentFiles();
  const theme = themeCSS(cfg);

  // Written out so the linked dev page picks up palette edits without a
  // separate step. dist inlines the same string rather than re-reading it.
  fs.writeFileSync(path.join(ROOT, 'theme.css'), theme);

  let styles, scripts;
  if (mode === 'dist') {
    const sheets = [
      fs.readFileSync(path.join(ENGINE, 'styles.css'), 'utf8'),
      fs.readFileSync(path.join(ENGINE, 'components.css'), 'utf8'),
      theme
    ];
    styles = '<style>\n' + sheets.join('\n') + '\n</style>';

    const js = [fs.readFileSync(path.join(ROOT, 'site.js'), 'utf8')]
      .concat(files.map(f => fs.readFileSync(path.join(CONTENT, f), 'utf8')))
      .concat([fs.readFileSync(path.join(ENGINE, 'expr.js'), 'utf8')])
      .concat([fs.readFileSync(path.join(ENGINE, 'speech.js'), 'utf8')])
      .concat([fs.readFileSync(path.join(ENGINE, 'app.js'), 'utf8')]);
    scripts = js.map(s => '<script>\n' + guard(s) + '\n</script>').join('\n');
  } else {
    // dev.html sits in the site directory and links the shared engine in place,
    // so these are relative to the site rather than to _shared. theme.css is
    // generated per site and stays local.
    const eng = '../_shared/engine/';
    styles = [eng + 'styles.css', eng + 'components.css', 'theme.css']
      .map(h => `<link rel="stylesheet" href="${h}">`).join('\n');
    scripts = ['site.js']
      .concat(files.map(f => 'content/' + f))
      .concat([eng + 'expr.js', eng + 'speech.js', eng + 'app.js'])
      .map(s => `<script src="${s}"></script>`).join('\n');
  }

  /* Functions rather than strings: a string replacement reads $' $` $& and $$
     as patterns, and what is spliced in here is content that may contain them. */
  let html = shell
    .replace('<!--STYLES-->', () => styles)
    .replace('<!--SCRIPTS-->', () => scripts)
    .replace('<title>Daily</title>', () => `<title>${cfg.name} - ${cfg.tagline}</title>`);

  if (mode === 'dist' && (html.includes('<link rel="stylesheet"') || /<script src=/.test(html))) {
    throw new Error('inlining incomplete - a src/href reference survived');
  }
  return mode === 'dist' ? html + VIEW_COUNTER : html;
}

function build() {
  const { config, errs: cfgLoadErrs } = loadSite();
  const cfgErrs = cfgLoadErrs.concat(config ? validateConfig(config) : []);
  if (cfgErrs.length) return { errs: cfgErrs };

  const { entries, errs: loadErrs } = loadEntries();
  const { errs: valErrs, perTrack } = validate(config, entries);
  const errs = [...loadErrs, ...valErrs];
  if (errs.length) return { errs };

  fs.mkdirSync(DIST, { recursive: true });
  const html = assemble(config, 'dist');
  fs.writeFileSync(path.join(DIST, 'index.html'), html);
  fs.writeFileSync(path.join(ROOT, 'dev.html'), assemble(config, 'dev'));

  return { errs: [], config, entries, perTrack, kb: Math.round(Buffer.byteLength(html) / 1024) };
}

function main() {
  const r = build();
  if (r.errs.length) {
    console.error('Validation failed:\n');
    r.errs.slice(0, 40).forEach(e => console.error('  ' + e));
    if (r.errs.length > 40) console.error(`  ... and ${r.errs.length - 40} more`);
    process.exit(1);
  }
  console.log(`${r.config.name} - ${r.entries.length} entries, ${r.kb} KB, ` +
    `${(r.entries.length / 30.4).toFixed(1)} months`);
  for (const t of r.config.tracks) {
    console.log(`  ${String(r.perTrack[t.id] || 0).padStart(3)}  ${t.name}`);
  }
}

if (require.main === module) main();

module.exports = { build, validate, validateConfig, checkSource, localiseShell, loadSite, loadEntries, VIEW_COUNTER, ROOT, ENGINE, CONTENT };
