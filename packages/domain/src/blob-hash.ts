/**
 * The hash of a stored data blob, in the encoding the client's hash fields use.
 *
 * Every `…Hash` the client reads — a subroom save's `DataBlobHash`, a room's, an invention's
 * `BlobHash` — is the SHA-256 of the blob's bytes, base64-encoded (44 characters, one `=`).
 * The loader keys its download cache by it, which is why a save serving `null` there is not
 * the same thing as a save serving nothing: the client has no way to tell the scene it
 * already holds from a new one.
 *
 * Read from the checksum `storage` records on the object at upload time, so this is normally
 * a HEAD with no body transfer; a blob stored before that (or by anything else) is
 * downloaded and digested instead.
 *
 * Null when the key isn't in the bucket — a save naming a blob that was never uploaded gets
 * no hash rather than the hash of nothing, the absent value the field already allows.
 */
export async function blobSha256(bucket: R2Bucket, key: string): Promise<string | null> {
	const head = await bucket.head(key)
	if (head === null) return null
	const recorded = head.checksums.sha256
	if (recorded !== undefined) return toBase64(recorded)
	const object = await bucket.get(key)
	return object === null
		? null
		: toBase64(await crypto.subtle.digest('SHA-256', await object.arrayBuffer()))
}

/** Base64 — the encoding the real API's hash fields come back in. */
function toBase64(bytes: ArrayBuffer): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}
