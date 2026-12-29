/** How the pages reach their own server. The iPhone app has a version of its own (ios-app/src/stand-ins): full address, token. */
export const siteFetch = (path: string, init: RequestInit): Promise<Response> => fetch(path, init)
