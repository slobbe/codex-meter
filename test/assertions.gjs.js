/** Run an operation and return its error if it matches the predicate. */
export async function assertRejects(operation, predicate, message) {
    try {
        await operation();
    } catch (error) {
        try {
            if (predicate(error) === true) return error;
        } catch {
            // Predicate failures can also contain sensitive values.
        }
        throw new Error(`${message}: unexpected rejection`);
    }
    throw new Error(`${message}: expected rejection`);
}
