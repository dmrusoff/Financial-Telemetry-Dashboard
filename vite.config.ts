import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { pathToFileURL } from 'url'

// Local Vite dev server middleware so /api/* Vercel functions work with `npm run dev`
function vercelApiDevPlugin() {
    return {
        name: 'vercel-api-dev',
        configureServer(server: any) {
            const env = loadEnv('development', process.cwd(), '')
            Object.assign(process.env, env)

            server.middlewares.use(async (req: any, res: any, next: any) => {
                if (!req.url?.startsWith('/api/')) return next()

                const urlPath = req.url.split('?')[0]
                const filePath = path.resolve(process.cwd(), `.${urlPath}.js`)

                try {
                    const rawBody = await new Promise<string>((resolve, reject) => {
                        let body = ''
                        req.on('data', (chunk: any) => {
                            body += chunk.toString()
                        })
                        req.on('end', () => resolve(body))
                        req.on('error', reject)
                    })
                    req.body = rawBody ? JSON.parse(rawBody) : {}

                    res.status = (code: number) => {
                        res.statusCode = code
                        return res
                    }
                    res.json = (data: any) => {
                        res.setHeader('Content-Type', 'application/json')
                        res.end(JSON.stringify(data))
                    }

                    const fileUrl = `${pathToFileURL(filePath).href}?t=${Date.now()}`
                    const mod = await import(fileUrl)
                    await mod.default(req, res)
                } catch (err: any) {
                    console.error('Local API error:', err)
                    res.statusCode = 500
                    res.setHeader('Content-Type', 'application/json')
                    res.end(JSON.stringify({ error: err.message || 'Internal Server Error' }))
                }
            })
        },
    }
}

// https://vite.dev/config/
export default defineConfig({
    plugins: [react(), vercelApiDevPlugin()],
    build: {
        rollupOptions: {
            output: {
                // Vite 8 (Rolldown) only supports the function form of manualChunks
                manualChunks(id: string) {
                    if (id.includes('node_modules/lucide-react')) return 'vendor-ui'
                },
            },
        },
    },
})
