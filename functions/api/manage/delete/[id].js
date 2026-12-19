import { jsonResponse } from "../../../utils/http.js";
import { getMetadata } from "../../../utils/metadata.js";
import { getMetadataStore } from "../../../utils/metadata-store.js";
import { deleteShortLink } from "../../../utils/shortlink.js";

export async function onRequest(context) {
    const { env, params } = context;

    const store = getMetadataStore(env);
    const metadata = await getMetadata(env, params.id);
    await store.delete(params.id);

    if (metadata?.shortId) {
        await deleteShortLink(env, metadata.shortId);
    }

    return jsonResponse(params.id);
}
