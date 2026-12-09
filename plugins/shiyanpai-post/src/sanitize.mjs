/**
 * HTML allowlist sanitizer for post bodies.
 *
 * `marked` deliberately passes raw HTML through, and `content_html` is advanced
 * free-form input. A blocklist of regexes is not a parser and is bypassable
 * (unquoted attributes, no whitespace before `on*`, protocol-relative URLs, …),
 * so this module delegates to `sanitize-html` (battle-tested parser + allowlist)
 * and keeps only the tags/attributes the post body actually needs.
 *
 * Inline styles are limited to a small safe subset (text alignment / colors /
 * font size / weight) so an admin-side renderer cannot be used for UI spoofing
 * (position: fixed, background images, …).
 */
import sanitizeHtmlLib from 'sanitize-html';

const ALLOWED_TAGS = [
  'p',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'strike',
  'del',
  'ins',
  'blockquote',
  'ul',
  'ol',
  'li',
  'pre',
  'code',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'img',
  'a',
  'hr',
  'span',
  'div',
  'sup',
  'sub',
  'figure',
  'figcaption',
];

const COLOR = [
  /^#[0-9a-f]{3,8}$/i,
  /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i,
];

const ALLOWED_STYLES = {
  '*': {
    'text-align': [/^(?:left|right|center|justify)$/i],
    'font-weight': [/^(?:bold|normal|[1-9]00)$/i],
    'font-style': [/^(?:italic|normal)$/i],
    'text-decoration': [/^(?:underline|line-through|none)$/i],
    color: COLOR,
    'background-color': COLOR,
    'font-size': [/^\d+(?:\.\d+)?(?:px|em|rem|%)$/i],
    'line-height': [/^\d+(?:\.\d+)?$/],
  },
};

/**
 * @param {string} html
 * @returns {string}
 */
export function sanitizeHtml(html) {
  return sanitizeHtmlLib(String(html ?? ''), {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ['href', 'title'],
      img: ['src', 'alt', 'title', 'width', 'height'],
      th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'],
      '*': ['style'],
    },
    allowedStyles: ALLOWED_STYLES,
    allowedSchemes: ['http', 'https', 'mailto'],
    // Body images are uploaded to the platform's OSS before this runs; only
    // http(s) image sources survive. data:/javascript: sources are dropped.
    allowedSchemesByTag: { img: ['http', 'https'] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript'],
  });
}
