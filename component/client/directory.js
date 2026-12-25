const KEY = 'softphone-directory';
const MAX_CALLS = 50;

/**
 * Clave con la que se comparan números: cuentan los dígitos o, si no hay, el nombre SIP.
 * @param {string} number
 */
export function sameKey(number) {
    const user = String(number).split('@')[0];
    return /^[+\d\s().-]+$/.test(user) ? user.replace(/[^\d]/g, '') : user.toLowerCase();
}

/**
 * Contactos e historial. Se guardan en el navegador y, a diferencia de la cuenta, no caducan. Si el almacenamiento
 * está bloqueado o dañado, empieza de cero y funciona sin guardar.
 * @param {Storage} [storage]
 */
export function createDirectory(storage) {
    let data = { contacts: [], calls: [] };
    try {
        const saved = JSON.parse(storage?.getItem(KEY) ?? 'null');
        if (Array.isArray(saved?.contacts) && Array.isArray(saved?.calls)) data = saved;
    } catch {}

    function save() {
        try {
            storage?.setItem(KEY, JSON.stringify(data));
        } catch {}
    }

    const find = number => data.contacts.find(contact => sameKey(contact.number) === sameKey(number));

    return {
        find,
        get calls() {
            return data.calls;
        },
        get contacts() {
            return data.contacts.toSorted((a, b) => a.name.localeCompare(b.name));
        },
        /** Añade el contacto, o cambia el que ya tenía ese número. */
        put({ name, number, note }) {
            data.contacts = [...data.contacts.filter(contact => contact !== find(number)), { name, number, note }];
            save();
        },
        remove(number) {
            data.contacts = data.contacts.filter(contact => contact !== find(number));
            save();
        },
        addCall(call) {
            data.calls = [call, ...data.calls].slice(0, MAX_CALLS);
            save();
        },
        clearCalls() {
            data.calls = [];
            save();
        }
    };
}
