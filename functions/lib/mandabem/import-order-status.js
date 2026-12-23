const logger = require('firebase-functions/logger')
const axios = require('axios')
const qs = require('querystring')
const { getServiceCarrier } = require('../util')

const parseMandabemStatus = (status) => {
  // eg.: 'Não entregue - destinatário ausente', still with the carrier
  if (/n[aã]o\s+entregue/i.test(status)) return 'shipped'
  if (/entregue/i.test(status)) return 'delivered'
  if (/encaminhado/i.test(status)) return 'shipped'
  if (/enviado/i.test(status)) return 'shipped'
  if (/postagem/i.test(status)) return ''
  return null
}

module.exports = async (
  { appSdk, storeId, auth },
  { order, mandaBemId, mandaBemKey }
) => {
  const { number } = order
  logger.info(`Tracking #${storeId} ${number}`)
  const shippingLine = order.shipping_lines?.find(({ flags }) => {
    return flags?.find((flag) => flag.startsWith('mandabem-'))
  })
  const carrier = getServiceCarrier(shippingLine?.app?.service_name)
  const params = {
    ref_id: number,
    plataforma_id: mandaBemId,
    plataforma_chave: mandaBemKey
  }
  if (carrier.slug) {
    // `loggi` or `jadlog`, unset for Correios
    // https://mandabem.com.br/documentacao
    params.transportadora = carrier.slug
  }
  const { data } = await axios.post(
    'https://mandabem.com.br/ws/envio',
    qs.stringify(params),
    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      timeout: 7000
    }
  )
  const trackingResult = typeof data === 'string'
    ? JSON.parse(data)
    : (data || {})
  const trackingData = trackingResult?.resultado?.dados
  const status = parseMandabemStatus(trackingData?.status)
  if (status === null) {
    // unknown status text (eg.: from Loggi/Jadlog), still save the tracking code below
    logger.warn(`No parsed fulfillment status for #${storeId} ${number}`, {
      trackingResult,
      data
    })
  } else if (status && status !== order.fulfillment_status?.current) {
    await appSdk.apiRequest(
      storeId,
      `/orders/${order._id}/fulfillments.json`,
      'POST',
      {
        shipping_line_id: shippingLine?._id,
        date_time: new Date().toISOString(),
        status,
        flags: ['mandabem']
      },
      auth
    )
    logger.info(`#${storeId} ${number} updated to ${status}`)
  }
  const trackingId = trackingData?.etiqueta && String(trackingData.etiqueta).trim()
  if (shippingLine && trackingId && !trackingId.includes(' ')) {
    const trackingCodes = shippingLine.tracking_codes?.filter(({ code }) => {
      return code.toLowerCase() !== 'aguardando postagem'
    }) || []
    const savedTrackingCode = trackingCodes.find(({ code }) => {
      return code === trackingId
    })
    if (!savedTrackingCode) {
      trackingCodes.push({
        tag: 'mandabem',
        code: trackingId,
        link: carrier.trackingLink
      })
      await appSdk.apiRequest(
        storeId,
        `/orders/${order._id}/shipping_lines/${shippingLine._id}.json`,
        'PATCH',
        { tracking_codes: trackingCodes },
        auth
      )
      logger.info(`#${storeId} ${number} tracking code ${trackingId}`)
    }
  }
}
