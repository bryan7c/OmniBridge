
const url = 'http://localhost:3107/v1/chat/completions';
const payload = {
    model: 'free-models-text',
    messages: [
        {
            role: 'user',
            content: 'Hello, what model are you?',
        },
    ],
};

async function inspect() {
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer sk-default-key'
            },
            body: JSON.stringify(payload),
        });

        console.log('Status:', res.status);
        console.log('Headers:', JSON.stringify(Object.fromEntries(res.headers.entries()), null, 2));
        const data = await res.json();
        console.log('Body:', JSON.stringify(data, null, 2));
    } catch (e) {
        console.error(e);
    }
}

inspect();
