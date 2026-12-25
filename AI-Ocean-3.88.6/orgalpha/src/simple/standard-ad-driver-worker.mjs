// This process loads only the account module whose bytes the parent has just verified.
process.once('message', async ({source, message}) => {
  try {
    const driver = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    let pending;
    function checkAllowed() {
      if (!pending) pending = new Promise(resolve => {
        process.once('message', reply => { pending = null; resolve(reply?.type === 'permit' && reply.allowed === true); });
        process.send({type: 'permit'});
      });
      return pending;
    }
    const value = await driver.run(message, {checkAllowed});
    const response = JSON.stringify(value);
    if (!response || Buffer.byteLength(response) > 2 * 1024 * 1024) throw new Error('invalid result');
    process.send({type: 'result', value}, () => process.disconnect());
  } catch {
    process.send({type: 'error'}, () => process.disconnect());
  }
});
