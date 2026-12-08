/**
 * Run a GI callback/finish pair without changing the object's prototype.
 * Return the finish value unchanged, including any out parameters.
 * @param {object} receiver
 * @param {string} method Method name without the _async or _finish suffix
 * @param {...any} args
 * @returns {Promise<any>}
 */
export function callAsync(receiver, method, ...args) {
    return new Promise((resolve, reject) => {
        receiver[`${method}_async`](...args, (_source, result) => {
            try {
                resolve(receiver[`${method}_finish`](result));
            } catch (error) {
                reject(error);
            }
        });
    });
}
