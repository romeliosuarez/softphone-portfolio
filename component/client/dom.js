/** Prefijo de los `id` del componente, para no chocar con los de la página. */
export const PREFIX = 'sp-';

/**
 * Un elemento del componente por su `id` sin prefijo.
 * @param {string} id
 */
export const byId = id => document.getElementById(`${PREFIX}${id}`);

/**
 * Crea un elemento. El texto entra siempre como texto, nunca como HTML.
 * @param {string} name
 * @param {{ className?: string, text?: string }} [options] El resto de claves son atributos.
 * @param {...Node} children
 */
export function element(name, { className, text, ...attributes } = {}, ...children) {
    const node = document.createElement(name);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, value));
    node.append(...children);
    return node;
}

/**
 * Cambia cada `{clave}` por su valor.
 * @param {string} template
 * @param {Record<string, unknown>} [vars]
 */
export const fill = (template, vars = {}) => template.replace(/\{(\w+)\}/g, (match, key) => (key in vars ? String(vars[key]) : match));

/**
 * Segundos en forma de `m:ss`.
 * @param {number} seconds
 */
export const clock = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
