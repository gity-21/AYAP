import requests

def fetch_lunar_surface_data():
    endpoint = "https://images-api.nasa.gov/search"
    payload = {
        "q": "lunar surface LRO", 
        "media_type": "image"
    }
    
    response = requests.get(endpoint, params=payload)
    
    if response.status_code == 200:
        data = response.json()
        # İlk mantıklı sonucun yüksek çözünürlüklü linkini alıyoruz
        image_url = data['collection']['items'][0]['links'][0]['href']
        return image_url
    return None

print(f"Optimum Görüntü URL: {fetch_lunar_surface_data()}")