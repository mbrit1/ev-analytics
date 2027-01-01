export const reasons = {
  readings: 'Add odometer and start SoC to at least two sessions',
  distance: 'Not enough distance yet',
  calibration: 'Add start and end SoC to more sessions',
  charges: 'Some sessions have no valid energy or cost',
  battery: 'Check start SoC and add any missing charges',
  ambiguous: 'Check the odometer values of these sessions',
}

export const consumption = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
