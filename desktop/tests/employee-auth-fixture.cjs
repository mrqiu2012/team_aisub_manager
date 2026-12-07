// The caller supplies a signed request bound to an already registered fixture.
async function passwordSession(signed, person) {
  return (await signed({ action: "login", no: person.no, password: person.password ?? "123456" })).token;
}

module.exports = { passwordSession };
