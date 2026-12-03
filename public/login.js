if (new URLSearchParams(location.search).has('wrong')) document.getElementById('err').textContent = 'That code is not valid.';
if (new URLSearchParams(location.search).has('locked')) document.getElementById('err').textContent = 'Too many tries. Wait a few minutes.';
