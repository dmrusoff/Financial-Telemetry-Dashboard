import { useEffect } from 'react';

const FAVICONS = {
    default: {
        svg: `data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22%234f46e5%22 stroke-width=%222.5%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22><path d=%22M12 2v20%22/><path d=%22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6%22/></svg>`,
        png: '/favicon.png',
        appleTouchIcon: '/apple-touch-icon.png',
        title: 'Financial Telemetry Dashboard'
    },
    admin: {
        svg: `data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22%234f46e5%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22><path d=%22M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z%22/><circle cx=%2212%22 cy=%2212%22 r=%223%22/></svg>`,
        png: '/admin-favicon.svg',
        appleTouchIcon: '/admin-apple-touch-icon.png',
        title: 'Admin Control Center'
    }
};

type FaviconType = keyof typeof FAVICONS;

export function useFavicon(type: FaviconType = 'default') {
    useEffect(() => {
        const favicon = FAVICONS[type] || FAVICONS.default;

        document.title = favicon.title;

        const svgLink = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
        if (svgLink) {
            svgLink.href = favicon.svg;
        }

        const pngLink = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/png"]');
        if (pngLink) {
            pngLink.href = favicon.png;
        }

        const appleLink = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
        if (appleLink) {
            appleLink.href = favicon.appleTouchIcon;
        }

        return () => {
            const defaultFavicon = FAVICONS.default;
            document.title = defaultFavicon.title;

            if (svgLink) svgLink.href = defaultFavicon.svg;
            if (pngLink) pngLink.href = defaultFavicon.png;
            if (appleLink) appleLink.href = defaultFavicon.appleTouchIcon;
        };
    }, [type]);
}

export default useFavicon;
