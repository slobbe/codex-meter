// Pass the method name without _async or _finish. Call both methods on the original
// receiver and return the finish result unchanged, including any out parameters.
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
