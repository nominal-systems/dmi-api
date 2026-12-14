import { ConfigService } from '@nestjs/config'
import * as fs from 'node:fs'
import { FrontendAuthGuard } from './common/guards/frontend-auth.guard'
import { FrontendController } from './frontend.controller'

describe('FrontendController', () => {
  let frontendController: FrontendController

  beforeEach(() => {
    frontendController = new FrontendController({ get: jest.fn() } as unknown as ConfigService)
  })

  it('serves the activity log page behind the frontend auth guard', () => {
    expect(Reflect.getMetadata('__guards__', FrontendController)).toContain(FrontendAuthGuard)
  })

  it('serves the activity log page from public/activity-log.html', async () => {
    const html = '<html>activity log</html>'
    const readFileSync = jest.spyOn(fs, 'readFileSync').mockReturnValue(html)
    const res: any = {}
    res.type = jest.fn(() => res)
    res.send = jest.fn()

    await frontendController.activityLog(res)

    const filePath = readFileSync.mock.calls[0][0] as string
    expect(filePath.endsWith('/public/activity-log.html')).toBe(true)
    expect(res.type).toHaveBeenCalledWith('text/html')
    expect(res.send).toHaveBeenCalledWith(html)
    readFileSync.mockRestore()
  })
})
